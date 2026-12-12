# koa 2: koa's page in kodiff's look (proposal, 2026-12-10)

The user: "I liked how you've designed the kodiff. I wonder if we
can design koa2 in the same style?" "koa2" is a second look for koa's page, not a new program (the
user confirmed it). Nothing here is
approved. `mockup.html` has eight states, a Look menu ("Fewer
surfaces" and "Before", which is koa as it ships), two widths
under 900, and Dark. Sizes are at a 13 px terminal font; the build
scales them as kodiff does (one design px is the font size / 13).

## The rule, from kodiff

Space, alignment and type divide the page. A fill is only for what
is a fill by its nature. A line is only for a mark or a cursor.

- **One text edge.** Every text of the transcript and the composer
  starts at the same x: the side padding (24 px; 20 under 560).
- **One mark column**, 12 px to the left of the text edge. In it:
  the user's bar, the composer's bar, the bar of a queued message,
  of a dialog and of an exit; a run's chevron; a command's "!".
- **Fills that stay**: the tints of a diff's added and deleted
  lines; an image; the marked row of a popup.
- **One floating surface**: a popup (completion, the model's
  picker, sessions): the page's colour, a 1 px edge at 18%, 10 px
  radius, one shadow.
- **Lines that stay**: one 1 px line at 18% over the dock, and one
  under a subagent's path row. Both are for content that scrolls
  under them.

## What changes

| Part | koa today | koa 2 |
| --- | --- | --- |
| User message | A solid accent block, 12 px radius, light text. | **F2 (the user chose it, 2026-12-10).** A band with a 9% accent tint from the pane's left edge to 24 px right of the measure, 6 px above and below the text, and a 2 px accent bar at the pane's left edge over the band's height. The text is at the text edge, in the text colour, at 400. The time stays at the right. |
| A quote in a user message | A paler bar on the accent block. | A 2 px bar at 18% and the secondary tone. |
| Inline code | The code font on an 8% chip. | The code font, no chip. |
| Code block | A 5% fill, a border, 7 px radius. | The code font, 16 px in from the text edge. No fill, no border. |
| Table | A line under each row; upper-case heads. | No lines. Heads in the secondary tone, in normal case. |
| Run line | The chevron at the text edge, then the text. | The chevron in the mark column; the text at the text edge. |
| Steps of a run | A 1 px line at their left. | A 16 px indent, no line. |
| A step's diff | A framed box with a head band. | The path as text; the lines with their tints, no frame. |
| A step's output, thinking | Framed code; text. | Text. |
| Composer | A floating glass field with a border and 12 px radius. | No field. The dock is the page's colour with one line over it. The draft is at the text edge with a bar in the mark column: 35% without the focus, the accent with it. So a draft looks as the user message that it becomes. |
| Composer's foot | Cells divided by 1 px lines. | Cells divided by 16 px of space. The status cell keeps its 15ch. |
| Queue | Tinted rows with a shadow. | Text rows in the secondary tone over the draft, with a 40% accent bar; "steer" or "follow-up" at the right. |
| Dialog of an extension | A glass card; the marked option has an 8% fill; framed buttons. | Text in the dock with an orange bar (an agent asks for input). The marked option has the cursor's 1 px accent lines above and below, as kodiff's cursor. The actions are text: the main one in the accent colour at 600. |
| pi exited | A card with a red edge. | Text with a red bar; the first line in the error colour. |
| "↓ Latest" | A glass capsule over the composer. | One text row in the dock, above the draft. |
| New messages | A divider with a label. | A 1 px accent line in the gap. It takes no height. |
| A subagent's path | A floating capsule at the top left. | One text row at the top, 26 px, with a line under it. |
| Shell command | "!" at the text edge. | "!" in the mark column. |

Unchanged: the 720 px measure at the left, the words, the keys,
the folded run's summary, the timings and their column, the
working dots, the follow and unread rules.

## Open, for the user

1. (Closed: the user chose F2.) The user message. The user (2026-12-10): the bar alone is "too
   minimal and hard to spot"; show several forms. State 9 has
   eight, and the "User message" menu puts one on every state:
   A the bar alone; B a 3 px bar and the text at 600; C the bar
   and a "You" label in the accent colour above the text; D the
   text in the accent colour at 500, no bar; E the bar and an 8%
   accent tint, 12 px left of the text to 16 px right of the
   measure; F a 9% tint band from the pane's left edge, no bar;
   G a 2 px line at 30% over the message (the look of kodiff's
   line between files) and the text at 600; H the solid block of
   koa today. On the light theme the 8% accent tint looks grey,
   not blue. The designer's choice is B or G: they add no fill.
2. The code block with no fill: enough, or a 4% fill as the one
   exception?
3. The composer with no field: is the bar enough to find it?
4. "↓ Latest" as a text row in the dock, or keep the capsule as a
   floating surface?

## Not checked

Only 900 px was looked at in light for states 1 to 4 and 6, dark
for 5 and 8, and 400 px for state 7. In the narrow pane the
toolbar covers the first message's time (koa today has the same
case). "Before" is a likeness of the shipped page, made from its
CSS, not the page itself. No hover, focus or motion is shown.
Media, sessions, the job view and the find bar are not drawn yet.

## The user message: the tint band (the user chose F, 2026-12-10, and asked for forms that add to it)

State 10. Each form has F's band: a 9% accent tint from the
pane's left edge, the text at the text edge, 6 px above and below.

- F: the band alone, to 24 px right of the measure.
- F2: and a 2 px accent bar at the pane's left edge.
- F3: and the text at 600.
- F4: the band goes over the pane's whole width.
- F5: a 16% tint (on the light theme 9% looks grey; 16% looks
  blue).
- F6: the bar and the whole width.
- F7: the bar, the whole width and the 16% tint.
- F8: 1 px lines at 45% accent above and below the band.

The user chose F2. The designer's choice was F6 or F7: the whole width makes the band
a row of the pane, as a diff's line in kodiff, and not a box that
ends in the middle of a wide pane.

## The composer: seven forms (proposal; the user, 2026-12-10: "composer need to redesign", asked for variants)

State 11; the Composer menu puts one form on every state. In each
form the foot (status, model, context, directory) is text under
the draft, and the queue is text rows over it.

- C1: the first try. A 1 px line over the dock; a 2 px bar beside
  the draft, 35% without the focus, the accent with it.
- C2: the draft is a band from the pane's left edge over the
  pane's whole width, as the user message (F2): a 5% neutral tint
  without the focus; a 9% accent tint and the 2 px accent bar at
  the pane's edge with it. Queued messages are paler bands (4%
  accent) over it. The foot is on the page's colour under the
  band. No line over the dock: the band is its top.
- C3: the whole dock (queue, draft, foot) is one 5% neutral band;
  with the focus it has the 2 px accent bar at the pane's edge
  over its height.
  The user (2026-12-10): "C3 I like but can we make it same width
  as messages?" So the band has the user message's width: from
  the pane's left edge to 24 px right of the measure (720 px at
  most), and the pane's whole width when the pane is narrower.
  Right of it, in a wide pane, the transcript shows down to the
  pane's bottom. The mockup has C3 as the default now.
- C4: as C1, but a "›" mark in the mark column in place of the
  bar.
- C5: no bar; a 1 px line under the draft over the measure, at
  18% without the focus, the accent with it (as kodiff's filter).
- C6: a floating field, the one floating surface: the page's
  colour, a 1 px edge at 18% (55% accent with the focus), 10 px
  radius, one shadow. The transcript shows under and beside it.
- C7: no bar; the dock's line is 2 px in the accent colour with
  the focus.

The designer's choice is C2: a draft is the same object as the
user message that it becomes, and the accent tint shows the focus
from far. Known fault of the mockup: in C2 the queue's "steer"
and "follow-up" labels go to the pane's right edge, not to the
measure's.

## The composer: the user's decisions (2026-12-10)

- **C3, at a message's width** is the composer (the section
  above has the forms).
- The band stays the neutral 5% tint with and without the focus;
  it does not take the accent tint. Sent messages (the accent
  tint) then stand out. The focus shows as the 2 px accent bar at
  the pane's edge over the dock's height.
- Queued messages stay as they are in the mockup: text rows in
  the secondary tone inside the band, over the draft, with "steer"
  or "follow-up" at the right, and no mark of their own.

The table's rows for the composer and the queue in "What changes"
are from the first try; this section replaces them.

## Completion stands at the caret (proposal; the user, 2026-12-10: not above the composer, closer to the cursor; "and no round border?")

States 5a and 5b.

- The popup's anchor is the token that it completes ("/re",
  "@re", a path), not the composer.
- Vertical: the popup's bottom edge is 4 px over the top of the
  token's line. It covers what is over that line: the draft's
  earlier lines, the queue, the transcript. When the room over the
  line is less than the popup's height, it opens under the line:
  its top is 4 px under the line.
- Horizontal: the text of its rows starts at the x of the token's
  first character (the popup's left edge is 9 px left of it: 1 px
  edge, 8 px row padding). The popup is moved left only to stay 8
  px inside the pane's right edge.
- It does not move while the user types more of the token. It
  moves with the token when the draft wraps or scrolls.
- Square corners: no radius on the popup and on its rows, and no
  padding round the rows; the marked row's 8% fill goes from edge
  to edge. The 1 px edge at 18% and the shadow stay (the user
  confirmed it, 2026-12-10).
- No hint line ("↑↓ move · ⇥ ↩ accept · ⎋ close") in the completion
  popup (the user, 2026-12-10). The rows and the keys do not
  change.

## Sending a message, and the scroll (the user, 2026-12-10; the details are the designer's proposal)

State 12 is live: it has a Send button, and the pane scrolls.

The user's rule:

1. A sent message goes to the top of the view, with empty room
   under it.
2. There is no automatic scroll. The reply fills the room and can
   go on under the fold.
3. The view stays, so the user reads the reply from its start.

This replaces the "following" state of the scroll rules in
`../koa/NOTES.md` (the view never follows the end).

The designer's details:

- **The room.** The last turn (from the last user message to the
  transcript's end) is at least as high as the view between the
  top padding and the dock. Only the last turn has this minimum;
  a new send takes it from the turn before. The room is the
  page's colour, with nothing in it.
- **The move on send.** The view moves so that the message's top
  is 14 px under the view's top (under the path row in a
  subagent's view). 150 ms, eased; at once with Reduce Motion.
  This is the one move that koa makes by itself.
- **A message higher than the view**: its top is at the view's
  top, as for any other.
- **While the reply grows**: no move. New blocks keep their
  220 ms reveal. The end row with the working dots is at the
  content's end, and so can be under the fold.
- **"↓ Latest"** shows when the content's end is under the dock's
  top. A click or End goes to the end once, in 150 ms. The view
  does not follow after that.
- **After the turn**: nothing moves. The room that the reply did
  not fill stays until the next send.
- **A message that enters the transcript later** (a steer, a
  queued follow-up at its delivery, a message from an agent, a
  job's notice): no move. The user can be in the middle of the
  reply. In the mockup the "steer" button shows this.
- **Not changed**: the view's place when the pane is hidden,
  shown, resized or loses the focus (it keeps its place); the
  unread divider and count for content that came while the view
  was away.

The user's answers (2026-12-10), which replace the lines above
where they differ:

1. A steer or a follow-up at its delivery: the view stays.
2. **Following from the end.** When the user's own scroll (the
   wheel, a key, End, a click on "↓ Latest") puts the content's
   end at the view's bottom (the dock's top, within 2 px) while
   the reply grows, the view follows the end from there: each new
   block keeps the end at the view's bottom, written at once, with
   no glide. Any scroll up by the user stops it. A send stops it
   too (the message goes to the top). After a send the content's
   end is over the view's bottom, in the room, so the view does
   not follow by itself: only the user's scroll to the end starts
   it. So "↓ Latest" goes to the end and then follows.
3. A pane that opens on an old session shows the end, as today.

- **"↓ Latest" during a run** (the user found the fault in the
  mockup, 2026-12-10): a click starts following AT THE CLICK, not
  when the glide arrives. The row goes away at once. The glide
  aims at the content's end as it is at each frame, so growth
  during the glide does not leave the view short of the end. A
  scroll up by the user during the glide stops it and the
  following.

## The user's decisions on the open points (2026-12-10)

- The completion popup keeps its 1 px edge line (square corners,
  no hint line).
- A code block has no fill: the code font and the 16 px indent
  only.
- "↓ Latest" is a text row in the composer's band, over the queue
  and the draft; not a floating capsule.

Points 2 to 4 of "Open, for the user" above are closed by this and
by "The composer: the user's decisions".

## The other parts in this look (the user approved them in the build's demo of unit 6, 2026-12-11: "looks good", as koa2-mgr reported it; the user asked for the parts that were not designed)

All of these are in the composer's band (C3) or on the page. The
first tries of the dialog, the exit and the path row are replaced.

- **The band has one bar**, at the pane's left edge over the
  band's height, and its colour says who has the keys: the accent
  when the draft has the focus; orange while a question waits; red
  after pi's exit; none without the focus. Nothing inside the band
  has a bar of its own.
- **A question of an extension** (4a, 4b): text in the band, over
  the draft: the title at 600, the detail in the secondary tone,
  the options as rows with their digit. The marked option has the
  cursor's 1 px accent lines above and below, over the band's
  width. A text answer is a line with a 1 px accent line under it,
  with no field. Cancel and the main action are text; the main
  one is in the accent colour at 600. The draft under it is at
  45%. No hint line.
- **pi exited** (7): the first line in the error colour at 600,
  the cause in the secondary tone, the actions as text. The draft
  is at 45%.
- **Sessions** (13): in the band, over the draft. The query's line
  has the accent line under it, with the scope's two words at its
  right (on: the text colour; off: the secondary tone). A session
  is two lines (name and directory; first message) with its time
  at the right. The marked one has the cursor's lines. No hint
  line. At most 8 rows, then the list scrolls.
- **Images** (14): an image keeps its own surface: no frame, 4 px
  radius. An image that is gone is its name and "removed" as text.
- **Draft attachments** (14): text chips in the band, over the
  draft: a small picture or a file glyph, the name, the size in
  the faint tone, and "×". No frame.
- **An open image** (15): over the whole pane on the page's
  colour at 94%, no blur; the name, the size in px and in bytes
  under it.
- **A subagent's view** (6): the path is one text row at the top,
  26 px, on the page's colour, with a 1 px line under it.
- **A job's view** (16): the same path row. The head is text: the
  name at 600 with its kind; the command in the code font after a
  faint "$"; the facts (from, started, log). The output is the
  code font on the page. The band has the status (a green dot
  while it runs), the count of lines, and the actions as text at
  its right; Stop is in the error colour. The band has no bar.
- **Find** has no page UI: it is the pane's own find capsule.

Not checked: only light at 900 px, and only states 4a, 13, 14 and
16 were looked at; 4b, 6, 7 and 15 were rendered but not looked
at. No dark, no narrow.

## Sessions: four forms (the user, 2026-12-10: did not like the first try)

- 13a: the first try. The list in the band with its own query
  line, two lines for each session, the cursor's lines.
- 13b: a popup at the caret, the same object as completion. The
  user types "/resume" and the query in the draft. One row for
  each session: the name, the first message in the secondary
  tone, the time at the right. The marked row has the 8% fill.
  The scope is the popup's last row, in the faint tone ("this
  directory · Tab: all").
- 13c: a page. The list takes the transcript's place, with the
  path row "@name › Sessions". One row for each session in four
  columns: name, first message, directory, time. The marked row
  has the cursor's lines. The draft is the filter; the scope is
  text in the band. Escape goes back.
- 13d: in the band, one line for each session, the query in the
  draft, the marked row with an 8% fill.

The designer's choice is 13b when the list is short work (pick a
recent session), and 13c if the user wants room for many sessions
and their directories.

## Sessions are a page, with search (the user chose 13c, 2026-12-10, and asked if it has search)

- The composer is the search. While the page shows, the draft's
  empty text is "Search sessions…", and each character filters
  the list at once.
- The search is over the name, the first message and the
  directory. It does not care about case. The matched text in a
  row is in the accent colour, with no fill.
- The band's first row has "N of M sessions" at the left and the
  scope's two words at the right; Tab changes the scope.
- ↑ and ↓ move the marked row (the keys stay in the composer);
  Return opens the session; Escape clears the search first, and
  with an empty search goes back to the transcript.
- No match: the page says "No sessions match" in the secondary
  tone at the list's place.
- The draft that the user had before "/resume" comes back when
  the page closes.

- **The list stands at the bottom, as in fzf** (the user,
  2026-12-10). The rows are over the composer's band and grow up
  from it: the best match is the lowest row, next to where the
  user types, and it is the marked one at each change of the
  search. ↑ goes to the next match (up), ↓ back down. With an
  empty search the order is by time, the newest at the bottom.
  The room over the list is empty. When the list is higher than
  the view it scrolls, and the view starts at its bottom.

## The parts that were undesigned (the user approved them, 2026-12-10: "looks good"; the user: "let's design what's undesigned")

- **The model's and the thinking level's pickers** (17a, 17b): the
  completion's popup (square, the 1 px edge, the shadow, no hint
  line), over the word in the foot that opens it, its bottom 4 px
  over the foot's line, the rows' text at the word's x. A check in
  the accent colour marks the value in use; the marked row has the
  8% fill. The model's rows: the name in the code font, the
  provider at the right in the secondary tone. Typing filters the
  models. The foot's word has no hover fill: under the pointer it
  takes the text colour.
- **Questions in a reply** (18): an option in the reply's text is
  in the accent colour with a 1 px underline at 45%. Under the
  pointer the underline is at full strength. The chosen option
  has a 2 px underline. No fill and no frame in any state (this
  replaces the "hover inversion" and the tinted chosen state of
  koa today). The controls after a question (Yes, No, Other,
  Answer) are the same accent text, at .92em. The behaviour does
  not change: a click puts the quoted question and the answer
  into the draft and does not send; a second click on the same
  question replaces the answer. In the draft a quote has a 2 px
  bar at 18% and the secondary tone.
- **Notices** (19): one text line with its time at the right, at
  the text edge, no chevron: the secondary tone; orange for a
  warning; the error colour for an error. The reload's and the restart's notices are such
  lines, with the words that the code has today.
- **Compaction** (19): a run line ("Compacted the context · 84% →
  12%") with the chevron in the mark column. Open, its summary is
  text in the secondary tone at the steps' indent.
- **Open thinking** (19): text in the secondary tone at the steps'
  indent, with lists and code as in a reply; no line at its left,
  no height limit box (it keeps today's 260 px limit and scrolls).
- **New messages** (19): the 1 px accent line in the gap over the
  first unread item, with no label and no height. The band's row
  says "↓ N new" in place of "↓ Latest" while there are unread
  items.
- **A code block over 15 lines** (19): the first 15 lines, then a
  text row at the code's indent: "Show N more lines" in the accent
  colour. No box, no fade.
- **The draft is open in an editor** (20): the band is at 45% with
  no bar; the status cell says "Editing…" at full strength (the
  editor's name is its tooltip, as today). A click on the band
  goes to the editor's pane.
- **Completion of a shell command** (21): the same popup at the
  caret; its rows are in the code font.
- **Narrow panes**: under 560 the side padding is 20; the band
  has the pane's whole width; the foot keeps today's rule (540,
  340, 200). The top inset under the pane's toolbar is the host's
  `--ko-inset-top`, as today; it is not designed again.
- **Browser mode**: the same page; no change.

Not checked: light at 900 px only; 17b and 21 were rendered but
not looked at. In the mockup the picker's x is by eye.

## Rulings on the build's inventory (the designer, 2026-12-10; koa2-mgr's list A to F)

The first rule for everything here: **today's words and today's
behaviour stand.** The mockup's words are stand-ins where they
differ from the page ("84% → 12%", "pi exited with code 1",
"Restart pi", "Close pane", "Confirm", "this directory", the job's
foot, the open image's caption): use the page's words.

**A fault of the mockup: there is NO status cell.** The user took
it out on 2026-11-15 (`../koa/NOTES.md`, "The foot without the
status cell") and that stands. The foot is: model · thinking, the
context, the extension statuses, the gap, the cwd. The Ctrl-G
state has no word; the band at 45% is the state and the editor's
name is the band's tooltip. The mockup hides the cell now.

Tones (F4): the library takes kodiff's build: secondary 65%,
faint 45%. The neutral band is 5%, a popup's marked row 8%, the
line 18%.

CSS, not React (F5): agreed. Prose, CodeBlock, Option, Dots,
RunLine, NoticeLine, DiffLines and Image are styles of the
library that the transcript's own DOM wears.

Scroll (E, F2, F3):

- No "· End" hint (no hint lines).
- A reply is not "new" while the reader is in the turn that they
  sent. Unread is only for content that came while the view was
  away from that turn, hidden or without the focus.
- A view that is at the end follows, however it came there (the
  user's scroll, "↓ Latest", a pane that opens at the end).
- A glide of more than two view heights is a jump, at once.
- A `!` command and a slash command at submit go to the top of
  the view as a sent message (the user, 2026-12-10): the row that
  the command puts into the transcript is the turn's first row,
  with the room under it. A slash command that puts no row there
  (it opens a popup or a page: /model, /thinking, /resume) moves
  nothing; that reading is the designer's.
- /reload moves nothing (the designer): the page starts again at
  its saved place, or at the end; the "reloaded" line is at the
  transcript's end. /restart is the same: koa writes no row at submit
  ("Reloading…" is in the alert line, and the notice comes from
  the new process), so nothing moves; only a command's error row
  at submit goes to the top.
- No status cell in the foot: the user confirmed it again
  (2026-12-10).

Components (A):

- Band row: the Band with one line (a queued row).
- Alert line: a NoticeLine in the error tone in the band, over
  the draft; up to 3 lines, then cut, the whole text in its
  tooltip.
- A timed question: the seconds left as text in the code font,
  faint, at the title's right. No burning line.
- Text area: a LineField of several lines: the accent line is
  under its last line; it grows to 6 lines, then scrolls.
- Facts pairs: the key in the faint tone, the value in the text
  colour, 16 between pairs, wrapping.
- Load row ("load earlier"): a TextButton line at the text edge,
  secondary tone, today's words.
- Message time: the code font at 10, faint, at the measure's
  right, on the first line; on its own line where today's rule
  puts it.
- Mention: the text colour at 600; under the pointer the accent
  colour with a 1 px underline; gone: secondary, no pointer.
- Path link: the code font in the text colour; under the pointer
  a 1 px underline in the secondary tone.
- PathRow: the back mark "‹" in the mark column, secondary. Names
  that do not fit are cut from the middle ancestors first; the
  last name keeps 40 at least; the cut ones are in a "…" word
  that opens a Popup.
- RunLine's marks: "!" in the mark column, accent at 600 (faint
  for a quiet command); the dots at the summary's start.
- Popup's row parts: a check in a fixed 10 slot at the left,
  accent; a kind tag at the right, code font at 10, faint; an info
  text after the name, secondary; pending: the dots at the row's
  text start; a group label: a faint code-font row at 10 that the
  keys skip.
- Match highlight: the accent colour, no fill, no weight change
  (also in completion, which is bold today).
- Column row: a grid of columns, each cut at its end (Sessions).
- Empty line: one secondary line at the list's place.
- Keyboard focus mark: a row has the cursor's lines; a word (a
  TextButton, a Link, a toggle word) has a 2 px accent underline
  3 under its baseline; an image and a checkbox have a 2 px accent
  outline 2 away. Never the browser's ring.
- Image states: loading: its size in the 5% tone; gone: text;
  focus: the outline.

Transcript (B):

- Attached paths of a user message: code-font lines under the
  text, in the band, as path links.
- Headings as today (1.3, 1.15, 1 em, 600). `hr`: a 1 px line at
  18% (it is content). Links: the Link.
- No code language label.
- The caret and redacted thinking: as today.
- The cwd, omitted and log lines: faint code-font lines, as
  today.
- An open agent or job step: its body at the steps' indent in the
  text colour, with no line at its left; a job's output in the
  code font with the 12-line cap and its own scroll.
- A notice of several lines: the time on the first line; the next
  lines wrap at the text edge; over 3 lines "Show N more lines".
- /session: a NoticeLine with facts pairs under it. /export: a
  NoticeLine with a path link. Compaction: the RunLine; while it
  runs, the dots.
- A shell command: running: the accent "!", the command, the
  dots, the time; ended: the command in the text colour and its
  time; failed: the command in the error colour; quiet: a faint
  "!". Its output is open by default, 12 lines, then scrolls;
  folded, the count of lines is at its right, faint.
- No hover label on an image; its size is in the open image's
  caption.
- The scrollbar: the thin native one; its thumb in the 18% tone,
  no track; the gutter as today.

Dock (C):

- A drop of files: the band's bar in the accent colour and one
  text row "Drop to attach" (today's words) in the band; no
  dashed frame, no new tint.
- The foot's extras: the extension statuses are cells; the token
  numbers are faint beside the percent; over 75% the meter's
  filled part is the warning colour.
- A queued row: the count of its attachments after its text
  ("· 2 files", faint); a "×" at its right, faint, the text
  colour under the pointer.
- "+N queued · title": a faint text row under the question.
- A question's buttons: TextButtons with today's words; a key's
  mark is the key in the code font, faint, after the word, with
  no chip.
- The exit: its time at the right, faint; "No session file was
  saved…" as a secondary line; a long message in the code font
  with a 140 cap and its own scroll.
- Sessions: loading: the dots at the list's bottom; an error: a
  line in the error tone and "Try again"; "current": a faint word
  after the name; the count of messages: a column of its own
  before the time, faint; the confirm while koa works: a question
  in the band (orange bar); a search that starts with "!", "/" or
  "@" is plain text; under 560 a row is two lines (name and time;
  first message), and the directory shows only in the "all"
  scope, before the first message.
- Completion: the kind tag and the directory's "/" are faint; the
  dots for a pending request; "… N more, type to narrow" and "no
  completions" stay as faint rows that the keys skip (they are
  facts, not key hints).
- A job's foot when it ended: no dot; the outcome word in the ok
  or the error tone, then today's facts; the actions as today's.
  ANSI colours as today.
- Chips: refused: the name and its reason in the error colour;
  uploading: the dots in the size's place.
- Hover: a TextButton and a foot's word take the text colour; a
  Popup's marked row follows the pointer; rows elsewhere have no
  hover look. Disabled: 45%.

## Topics come back, simpler (the user, 2026-12-11; to design AFTER koa 2 lands)

Not part of koa 2's units. No mockup yet. This section holds the
mechanism so that it is not lost.

The user's mechanism:

1. Each user message is in one topic.
2. The user chooses an existing topic or makes a new one; nothing
   guesses it.
3. A turn that a user message starts has that message's topic.
4. A subagent or an async job has the topic of the turn that
   started it.
5. A turn that a subagent's message or a job's end starts has the
   same topic.

How the user chooses:

- The topics widget is at the right, as before.
- There is no "all messages" view. The widget has a row "+ new
  topic"; with it chosen the chat is empty.
- A new topic gets its name from a small model after its start
  (as Zulip's recap).
- Rename by a double click; archive and restore; merge by a drag.

The designer's added rules, which the user agreed to ("agree with
all"):

1. Session-wide rows (reload, compaction, a provider's error, pi's
   exit) show in every topic.
2. While a turn runs in topic A, a message sent in topic B is not
   a steer: it waits and starts its own turn in B after A's turn.
   A steer is only for the running turn's own topic.
3. koa tells the agent the topic of each message.
4. The widget's rows show what happens in the topics that are not
   on the screen: working, an unread count, the orange mark when a
   topic waits for the user.
5. A drag of a topic onto a user message moves that turn to the
   topic (for a message sent in the wrong place).

Open, the user's own point: a turn that a PEER agent's message
starts, with no turn of the user behind it. The user: maybe this
is the one place that needs a classifier, with a small model, to
choose the topic. Not decided. The designer's first proposal was:
the topic that last talked to that agent, or else a new topic.

Smaller points, the designer's, with no objection: the messages of
a session before any topic are the first topic; a new topic reads
"New topic" until it has its name; a queued message keeps the
topic it was written in; a subagent's view has no topics; a narrow
pane has the widget's one-line form.

## Rulings during the build (the designer, 2026-12-11)

- An ended `!` command shows its END clock time at the row's right
  (as a notice's time), not a duration: pi's session keeps only
  the end's timestamp, and a fresh render must equal the live
  view. While it runs: the dots and the elapsed time.
- The user's band looks grey on the light Kido theme (9% accent
  over the cream page). That is the chosen form (F2).
- In a step's diff the tint starts var(--s-4) left of the text.

- The parts of "The other parts in this look" were built in unit 6
  and the user approved them in its demo (koa2-mgr's report to the
  designer; the user did not say it in the designer's pane): the
  band's one bar by state, the question (options, a text answer, a
  timed question), pi exited, images and attachment chips, the open
  image, the subagent's path row, the job's view. As built, where
  it differs from the mockup: today's words; a key's mark is "esc",
  "↩", "⌃↩" as faint code-font text; the actions stand at the text
  edge, Cancel then the main action; a gone image is the line
  "Image unavailable" in its image's place; the open image's
  caption is the name, the size in px and in bytes, with no hint.
