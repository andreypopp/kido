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
  first character (the popup's left edge accounts for the
  border, popup padding and row inset). The popup is moved left only to stay 8
  px inside the pane's right edge.
- It does not move while the user types more of the token. It
  moves with the token when the draft wraps or scrolls.
- See the shared popup spec for corners and padding. The edge and
  shadow stay.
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

- The completion popup keeps its 1 px edge line and has no hint line.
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
  completion's popup (the 1 px edge, the shadow, no hint line), over the word in the foot that opens it, its bottom 4 px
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

## No unread line (user, 2026-12-12)

The user removed the "new messages" line: "we don't need this at
all now". koa draws no line above the first unseen row, in any
view. `.ko-unread` and `unread.css` leave the library. Kept
(the user did not object and approved the final demo with it): the counts of new replies (the
topic widget, the narrow title, "↓ N new") and the landing place:
a view with unseen rows still opens at the first unseen row.

## Running work above the composer (approved by the user through @ko, 2026-12-14, with the decisions at the section's end)

Mockup: `work-strip.html`. The user's words: running tools render
above the composer, sticky, out of the layout, so they shift nothing
when they show or go; finished steps render into a "Worked for"
widget in the chat that never changes afterwards.

The designer's proposal:
- **The work line.** A row of the composer's band, out of flow above
  it as "↓ Latest" is (band fill, the band's bar, 30 design px: 12
  above an 18 px line). Content: the dots, "Working", the turn's
  elapsed time (code font, tabular), the name of the step that runs
  (code font, text colour) and its summary (faint, cut at its end),
  and "+N" at the right when more steps run at once. While the model
  writes prose: the dots, "Working" and the time only. It shows in
  the frame of the turn's start and goes in the frame of its end or
  abort; no fade. While a question or dialog is open the turn waits:
  the line is hidden.
- **Opened.** A click on the line (the whole row; the fold mark in
  the gutter) opens the steps of the open segment above it: oldest
  first, a row of 22 px each in the code font, the ended ones with
  their time, the live ones with dots, a failed one in the error
  colour. Max 8 rows or 40% of the pane's height, then it scrolls and
  keeps to its end. Lines only: a step's detail is read in the chat
  after it ends. Open or closed is page state, kept across turns.
  Not in Tab order; find and copy do not reach it.
- **The chat while a turn works.** No in-progress run in the chat.
  The ending slot stays, always, empty, and is as high as the work
  line (30), so at the chat's end the line covers only the slot. The
  dots of the ending row and of live steps go from the chat.
- **When work enters the chat.** By segment: when a segment closes
  (the model's prose starts, a post or a user message arrives, the
  turn ends or is aborted) its steps become one "Worked for N" row,
  in the same frame as the row that closed it. The row is final:
  later steps never join it; they make a new row. Its fold is the
  user's own.
- **Stack above the band,** top to bottom: "↓ Latest", the opened
  steps, the work line; then the band: question / exit / job cards,
  the queue, notices, attachments, the draft, the foot.
- **Views.** Subagent view: the same line for that agent's turn. Job
  view: none. Root topics: the line shows in every view while the
  session works; in a topic's view whose topic is not the open
  segment's, and on all topics, the working topic's name stands
  after the time in its ink.
- **Reduced motion:** static dots; nothing else animates anyway.
- **Narrow:** the same line; the summary is cut, the time and "+N"
  stay.

Conflicts with shipped rules, for the user:
- "One work row for each turn" (2026-12-14, morning) folds trailing
  output into the row before the post: that changes a rendered row.
- "A report received while idle can join the last run" changes a
  rendered row.
- The run row's live time and dots in the chat go.

### The check against "no ups and downs shifts ever in chat UI" (the user's invariant, 2026-12-14; the designer's audit)

Holds as proposed: the work line, its opened list and "↓ Latest"
(out of flow, they cover and never move); the "Worked for" row
(placed once at the chat's end, final); the ending slot (constant).

Does not hold, with the option that keeps it:
1. Following. A view at the end that scrolls by itself as text
   comes moves every row up. Keep: no automatic scroll. A send lands
   the message at the top with room under it; text grows into the
   room and then under the fold, and "↓ Latest" shows.
2. The dock's height (queue rows, question and exit cards, chips, a
   draft of several lines). Keep: the dock grows over the chat; the
   scroll offset is not changed, only scroll room is added under the
   end.
3. The "new messages" line as a row with gaps. Keep: draw it in the
   existing gap between two rows, with no height of its own.
4. A row placed above rows that show: a segment's row filed at its
   start time on all topics; trailing output folded into the row
   before the post; a failed trailing row before the post; a report
   that joins the last run. Keep: every new row goes at the chat's
   end, at the time it is rendered; trailing work is its own row
   after the post.
5. A running `!` command's output in the chat while a turn adds rows
   under it. Keep: it runs in the work line's list and enters the
   chat when it ends.
6. Streaming text that gets shorter: a long fence that folds after
   15 lines, and the four accepted Markdown reflows. Keep: a fence
   never shows more than 15 lines while it streams; a block's height
   never decreases (the final render keeps the shown height).
7. The reply field after the last group on all topics moves down
   when its group grows. Keep: it counts as the chat's end, with the
   slot; or the last group has no field while its topic works.
8. Images with no size before they load. Keep: reserve the box from
   the record's dimensions; with none, a fixed box.
Outside the invariant (the user's own act or the window): a fold or
unfold by click, "Show N more", a drag of a message, archive, a pane
resize or font change, a history page above (the anchor holds the
row that is read).

### The user's decisions (2026-12-14, through @ko)

The governing rule: "no ups and downs shifts ever in chat UI".
The design is approved with these decisions; where a line above
says otherwise, this list wins.

- Following stays: a view at the end scrolls by itself as today.
  The audit's item 1 is rejected.
- A collapsed widget's height never changes when steps are added to
  it; only its duration text changes. So a "Worked for" row may gain
  steps after it is rendered while it is collapsed. If the reader
  opened it, it grows: that is the reader's own act.
  - Trailing output after a post folds into the row before the post
    ("One work row for each turn" stays). A post with no row keeps
    its fold mark as built. The audit's items 4 and 5 are rejected
    for this case.
  - A report that arrives while idle joins the last run's collapsed
    row.
  - So "the row is final: later steps never join it" above is
    replaced by: a segment's steps enter the chat as one row when
    the segment closes; the row's collapsed height is final.
- Work enters the chat per segment.
- The opened list has lines only.
- The work line shows in every view, with the working topic's name
  in its ink when that is not the view's topic.
- The work line is hidden while a question waits.
- The ending slot is 30 design px.
- The list's open or closed state is kept across turns.
- The "new messages" line has no height: it is drawn in the gap
  between two rows.
- Docks cover the chat; a change of the dock's height moves no row.
- A streaming fence shows at most 15 lines; no block gets shorter.
- A running `!` command runs in the work line's list and enters the
  chat when it ends.
- Image boxes are reserved before load.
- The reply field after the last group of all topics is part of the
  chat's end, with the slot.

## The topics widget in a subagent or job view (proposal 2026-12-14, not approved)

Mockup: `widget-in-child.html`. The user's question: "can we keep
rendering topics widget while we switch to subagent / job views?"

The designer's proposal:
- Wide: the widget stays in its place in a subagent's and a job's
  view, the same rows at the same positions. Only the chat column
  changes (the path row in the title's place, the child's chat, its
  dock). The switch is one frame: no blink and no move of the
  widget.
- The mark: the shown child's row has the strong band and 3 px bar
  in its topic's colour. Its topic's row has the pale band (5%) and
  the pale bar: "inside this topic". The topic's other children
  have no band (as built and accepted, 2026-12-14; first written:
  they keep the pale band). No other topic is marked. The child's topic
  is opened in the widget (its rows show) while its child is shown,
  also past "+ N more" when the child is under it.
- A child with no topic (unfiled): no topic is marked. Unfiled
  children stand after the live topics under a faint label row "no
  topic" (the look of the "archived" label; absent with no such
  child), with no child indent at the first level and no bar at
  rest. Shown: the strong band and 3 px bar in the neutral tone.
- Clicks: a topic row or "all topics" returns to the root view with
  that topic; a child row shows that child; the shown child's row
  does nothing. The path row keeps its back arrow and crumbs.
- Counts, times, "queued", archive and restore, rename, drags and
  Control-Tab work as in the root view. Control-Tab from a child
  goes to the next topic in the root view.
- Unread: the child's view does not mark the root's replies as
  seen; the widget's counts go on.
- Narrow: the path row keeps the narrow title line's marks at its
  right (waiting dot, count, "N topics"); a click on them opens the
  same popup, with the child marked. The crumbs take the room that
  is left and cut as today.
- The work line: in a child's view it is that child's (the
  work-line spec). The root's work then shows only in the widget's
  marks. No overlap of place: the widget is at the right of the
  measure, the work line on the composer's band.

## A waiting message in the chat (proposal 2026-12-14, not approved)

Mockup: `pending.html`. The user's words: a follow-up or a steer is
submitted "directly to the topic immediately" and rendered "in grey
colors until the agent sees it"; today it waits above the composer.

The designer's proposal:
- **Place.** A waiting message is a row of the chat at once: in its
  topic's chat at the end, on all topics in its topic's last group
  above that group's reply field (a send from the bottom composer:
  a new group at the end). Waiting rows are the chat's END AREA,
  with the empty slot and the reply field: [rows] [waiting rows]
  [slot]. The work line covers the slot as before.
- **Output while it waits** enters ABOVE the waiting rows. While the
  view follows, the waiting rows stay at the same place above the
  composer and the chat above them moves up, as following does for
  all new text. A reader's anchor holds the row that is read.
  The other form (output under the waiting row) keeps the row still
  in every case but shows an order that a reload does not give;
  not recommended.
- **Gray.** The user-message row with: the neutral band (5% of the
  text colour), a 2 px bar in the faint tone, the text in the
  secondary tone, images and chips at 50%. In the time's place the
  word "steer" or "follow-up" (code font, mini, faint). Same
  padding, type and height as the delivered row.
- **Delivery.** In one frame: the topic's tint and bar, the text
  colour, the delivery time in the word's place. No fade. The row
  keeps its height and its place and leaves the end area; later
  output enters under it, above the rows that still wait.
- **Several.** In delivery order: steers first, then follow-ups,
  each in send order. A steer sent after a follow-up goes above it
  (the user's own send moves the follow-up one row).
- **A send while working** resumes following: the view goes to the
  end, as after any send. Waiting rows are never unread.
- **Remove and take back.** Under the pointer the word is followed
  by "×": a click takes that message out of the queue and the chat.
  Option-Up takes all waiting messages back into the draft, as
  today. A refused delivery and a stop that returns the queue: the
  rows leave and the text is in the draft, with the notice in the
  dock as today. The rows that leave are end-area rows, so no
  delivered row moves.
- **The dock** has no queue rows. It keeps "↓ Latest", the work
  line, the question, exit and job cards, notices, the draft's
  attachment chips, the draft and the foot.
- **Views.** A subagent's view: the same. A job view: none. A
  waiting row shows only in its topic's chat and on all topics.
- **Reload.** The rows are drawn from the session's queue, as the
  dock's rows are today, so a reload shows them again.
- The waiting band and the composer's band have the same fill and
  touch when the waiting row is the last row: they read as one
  block above the composer. Intended; to judge in the demo.
- Correction (2026-12-14, at the unit's first captures): waiting
  rows have the chat's normal gap between two user messages from
  the send, the first one too; the mockup's 2 px between waiting
  rows was wrong, because a row cannot move at delivery.
- Rulings for the unit (the designer's): on all topics a waiting
  row always stands at the end (a new end group of its topic when
  the final group is another topic's); the group's reply field or
  its reserved height is there from the send; height that the end
  area gives up becomes free room at the end, not a hole; a short
  chat's free room is above the waiting rows and is used up by
  growth before any scroll.
- Settled in the unit (2026-12-14): every waiting end group has its
  working reply field from the send, also for a topic that the same
  send made (koa writes the topic at the send). No height is
  reserved as paper for a field; that earlier ruling is dropped.
- The user at the demo (2026-12-14): "it should function like a
  messenger interface". No empty room anywhere. A waiting row
  stands directly after the chat's content, also in a short chat;
  a removal or a delivery leaves no gap. Output before delivery
  still enters above the waiting rows, so in a short chat they move
  down as it comes; in a chat that scrolls and follows they stay
  still above the composer. This replaces the designer's free-room
  rulings above (the room at the end after a removal, the short
  chat's room above the waiting rows, the kept height of a moved
  reply field). After a removal in a following view the rows above
  come down by one row. Not decided: whether the work-line unit's
  kept height under a revised reply goes too.
- The user, later the same day (it replaces "output enters above
  the waiting rows", the end area and the steer-first order): a
  sent message goes into the chat at once, directly after the
  content, and all later work and output stand UNDER it in arrival
  order, as in a messenger. At delivery nothing moves: gray to
  delivered in place. Each send stands where it was sent, in send
  order. A removal takes the row out and the rows under it move
  up. A reload may show the session's order; accepted. On all
  topics a send to A after a B group makes a new A group at that
  place, and later B output makes a new B group under it. The
  mockup `pending.html` states 2 and 3 are superseded; its gray
  look, the kind word, the "×" and Option-Up stand.

## Sending: one rule (user correction 2026-12-14, relayed by the pending manager)

This replaces the short-lived rule "every send follows the end".
Every send, idle or while the agent works (a prompt, a steer, a
follow-up, a `!` command), in every view, places the new message
at the chat's end, in messenger order, and scrolls so that the
message stands at the top of the screen, with room under it for
the reply. The reply and later output fill that room; the view
does not follow past it, and "↓ Latest" shows when output goes
under the fold. A second send while the first is worked on lands
at the top again. A waiting message still changes to delivered in
place. The bottom composer of all topics still switches to its new
topic's chat. A reply that the model revises reflows to its new
size, as an edited message in a messenger does: no kept height
under it. The 15-line cap of a streaming fence stays.

## Quotes: the time, the mark, the selection (the designer's spec for @ko, 2026-12-15; the user asked for the fixes)

- **No time row.** A user message never has a row that holds only
  its time. The time stands at the right of the message's first
  line, whatever its first block is, on that line's baseline,
  ending on the measure's edge, in its usual font and tone. This
  replaces the rule "a block-first message keeps a separate time
  row" for every block.
  - First block wraps (a quote, a list, a paragraph): only its
    first line is shorter, by the time's width and the usual gap;
    the next lines have the full width.
  - First block is a box that scrolls sideways (a code fence, a
    table): the whole box ends before the time's column, so the
    time never covers code. The blocks after it have the full
    width.
  - A quote-first message: the band's top padding, then the
    quote's first line with the time at its right, with no extra
    space above the quote.
- **The mark stays a bar.** No Unicode glyph in place of ">". In
  the chat a quote is a 2px bar at 18% of the text colour and the
  secondary tone, as now. In the draft the ">" stays hidden and
  the bar is drawn in the line's indent (14px a level), as now.
  Light and dark use the same mixes. The message's text keeps
  its ">" (copy, the session, the agent).
- **Selection in the draft.** The hidden "> " takes no width: no
  gap shows where it was. On a quote line the highlight starts at
  the text's left edge (after the bar and its indent) and never
  covers the bar or the indent. A line that is selected through
  its end is highlighted to the end of its text, as a plain line
  is. An empty quote line that is selected shows the usual
  narrow mark at the text's edge. Copy of such a selection has
  "> " before each quote line.
- **Answers to the build (2026-12-15).** The time shares the
  baseline of the first line of text that the message shows: a
  fence's first code line, a table's head row. A thematic break
  first: the rule is on the middle of a normal first-line slot and
  ends before the time's column. An attachment-only message: the
  time (or "steer", "follow-up") is on the first path line's
  baseline, or, with thumbnails first, on the baseline of a text
  line that would start at the thumbnails' top; the thumbnail row
  ends before the time's column. The rule holds for assistant
  replies too; it adds no time where a reply has none.

## The work line, redesign (A at 22 px: approved by the user, 2026-12-15)

Mockup: `work-line2.html`. The user: the line "takes much vertical
space and hard to distinguish it from composer".

- **A (recommended): the line stands on the chat's paper.** The
  band is the composer only, with the same height idle and working.
  The work line, its opened list and "↓ Latest" stay out of flow
  above the band, but with the paper fill (`--ko-bg`, opaque) and
  without the band's bar. The line keeps 30 design px, which is the
  chat's ending slot, so at the chat's end it covers only the slot.
  Content centred in the 30 (`align-items: center`, no top
  padding): the fold mark at 9 px in the gutter, the dots, "Working"
  (prose, `--fs-ui`, `--secondary`), time, step name and summary
  (code, `--fs-small`) as today. It reads as a "Worked for" row of
  the chat. When the reader is not at the end, the top row of the
  stack ("↓ Latest", else the line) has a 1 px `--line-color` line
  at its top; at the end, none. The opened list: paper fill, a 1 px
  line at its top and one between it and the work line.
- **B: a thin row of the band.** Band fill and bar stay; 22 px;
  all text in the code font at `--fs-mini`; a 1 px `--line-color`
  line between it and the draft. The ending slot stays 30.
- No shift in either: the stack is out of flow, and the slot and
  the band's height do not depend on the turn's state.
- **Chosen: A, 22 design px high** ("I like A but let's make it
  same height as B"). The line is 22 px, flush on the band's top;
  the chat's ending slot stays 30, so 8 px of paper stand between
  the chat's last row and the line. Type as in A (not B's small
  code font). B is not built.
- **Alignment, measured in the mockup (2026-12-15).** One left
  edge at `--side` (24): chat text, "Worked for", the line's dots,
  the list's step names, "↓ Latest", the draft. One right edge at
  W-24: chat times, step times, live-step dots, the foot's last
  cell. The fold mark as the chat's run mark: 9 px from the pane's
  edge, `--fs-ui`, on the work line open or closed. One row height
  for the whole stack: Latest, each step and the line are 22, text
  centred (centre within 0.5 px of the row's). The list has no
  padding of its own (main has `--s-3` at its top: remove), so the
  rows are an even 22 grid between the two 1 px lines. Gaps in the
  line: 8 (`--s-4`) between dots, "Working", time, name, summary.
- **The fold mark is one glyph (the user, 2026-12-15: "this is not
  centered").** Main draws "⌄" when open; that glyph's ink sits
  about 3 px lower than "›" and the dots. Rule: the work line's
  mark is the chat's run mark (`.ko-run-mark`: "›", code font,
  `--fs-mini`, a 9 px box that starts 9 px from the pane's edge),
  closed and open; open is the same glyph turned 90 degrees, as
  `.ko-run-open` does. No "⌄". The centre of the mark's ink is
  within 1 px of the centre of the dots, in both states; a test
  measures it from the drawn pixels.
- **The row is centred in its strip (the user, 2026-12-15: "this
  is not as well").** Supersedes "the slot stays 30, 8 px of paper
  above the line": the chat's ending slot becomes 22 design px, the
  line's height, so the line fills the paper strip between the last
  row and the band exactly, with no free paper above it. The slot
  stays constant (22 idle and working): no shift. In the row, three
  centres stand on the row's centre line (11 of 22), each within
  0.5 px, measured from the drawn pixels: the dots, the fold mark's
  ink, and the middle of the capital height of "Working". The line
  box alone puts them 0.6 to 0.75 px high; the mockup moves the
  content down by that.

## All topics: the group's title sticks (approved by the user, 2026-12-15)

The user: "can we make the topic header sticky? so it sticks on
scroll and we see immediately which message we are reading". No
mockup; the row itself is today's `.ko-topic-group`, unchanged.
Approval: relayed by the unit's manager from @ko, who asked the
user "Should I start the unit with the spec as it is now: a sticky
title in wide panes, and the name swap in the pinned line in narrow
panes?"; the user answered "Yes". The designer did not see that
exchange. The later "exact" and "more answers" items are the
designer's rulings, not the user's.

- **What sticks.** Each group's title row, and only it. A group
  (title, its rows, its reply field) is one block, and the title is
  `position: sticky` in it. The row keeps its place in the flow, its
  height (`--h-title`), its margins, its bar and its text: nothing in
  the layout changes, stuck or not. Never change a size or a margin
  on the stuck state.
- **Where.** Wide (no pinned line on All topics): at the pane's top,
  `top: var(--ko-inset-top)`. The topics widget's first row is centred
  on that 36 px row, as it is on a topic's title. Narrow: directly
  under the pinned line, `top: calc(var(--ko-inset-top) + var(--h-title))`;
  the head is then two rows, the pinned line and the group's title.
  Width: from the pane's left edge to the text measure, as the row is
  today; it never covers the widget. Above the chat's rows and bands,
  under `#topics` and under every popup.
- **Stuck look.** Fill `--ko-bg`, opaque (the row has the fill
  always; on paper it does not show). While it is stuck, a 1 px
  `--line-color` line at its bottom, the same as the topic title's
  line (`.ko-topics-line::after`: opacity, 120 ms ease-out, none with
  Reduce Motion). Not stuck: no line. Narrow: while a group's title is
  stuck, the pinned line's own line is hidden, so the two-row head has
  one line, at its bottom.
- **Push-off.** The browser's own: the title stays until the group's
  end (the bottom of its reply field) reaches the title's bottom, then
  it leaves with the group. The next group's title comes up through
  its normal margin and sticks when it reaches the top. No animation
  and no cross-fade. In narrow the leaving title goes under the pinned
  line.
- **Session-wide rows** are in no group, so no title is stuck while
  they are at the top: the group before them has taken its title away.
- **Click.** As today, stuck or not: the name is the button "Show
  topic NAME" and goes to the topic's chat. No second action (no
  scroll to the group's top). Hover underline as today.
- **Reply field.** It is the group's last row; the title leaves as the
  field's bottom passes it. A focused field in a group higher than the
  view has its topic's title stuck above: that is the wanted reading.
- **Rows under it.** Open "Worked for" lists, bands, the "new
  messages" line and code boxes pass under the opaque title; their
  gutter marks too.
- **Landings.** Every landing on a row of a group puts that row
  directly under the stuck title, not under the pane's top: the sent
  row (the title above it is then the same sight as "a send that
  starts a group"), the first unseen reply or its line, find, and a
  restored anchor. A landing on a group's title or on a session-wide
  row is as today. "↓ Latest" and the work line are at the bottom and
  do not meet it.
- **Not here.** A topic's own chat, a subagent's and a job's view have
  no groups; nothing changes there.
- **Narrow: one row (the user, 2026-12-15: "i don't think we need
  two lines? All Topics title could just go away").** Supersedes the
  two-row head and the narrow `top` above. In a narrow pane no group
  title sticks. The pinned line stays one row, and its name cell shows
  the name of the group that is at the top, in that topic's ink, with
  the line's bar in that topic's colour, in place of the All topics
  name. The right side of the line (waiting dot, count, "N topics")
  and its click (opens the topics list) do not change. The switch is
  at the frame in which the group's own title row is exactly under
  the pinned line (same height, same left edge, same font: the name
  does not jump); it goes back to the All topics name when the
  group's end (the bottom of its reply field) passes the line's
  bottom, and while a session-wide row or the chat's start is at the
  top. No animation. The line is out of flow: no shift. Landings in
  narrow: as today, under the pinned line. Wide is as above.
- **Landings, exact (answers to the unit's manager, 2026-12-15).**
  Wide: a landed row stands under the stuck title at the same
  distance that a group's first row has from its title in the flow,
  so a landing on any row looks as the start of a group does; not
  flush on the title's line. A restored anchor keeps its measured
  offset exactly (the user's own position, also when the row was
  partly under the title); only the sent row, the first unseen reply
  and find use the new offset. Narrow: the pinned line's own 1 px
  line follows the existing scrolled rule, unchanged.
- **More answers (2026-12-15).** The stuck title's 1 px line stays
  for the whole push-off, until the title is gone: the title still
  covers its group's last rows then. It shows whenever the title is
  not at its flow place over other rows. The read area starts under
  the opaque head: a post that is only behind the stuck title (wide)
  or the pinned line (narrow) is not seen.

## All topics: a reply option whose field is not there (designer's ruling, 2026-12-15)

A click on a reply option under a post writes the quoted question
and the answer into the draft of that post's topic and shows that
draft. In All topics the draft shows in the topic's reply field.
Two cases have no such field, and one rule covers both: the page
switches to that topic's chat, at its end, with the answer in the
composer and the composer focused. Nothing is sent. All topics
keeps its scroll position for the return, as for a send that makes
a topic.
- (a) The topic is archived: the switch does not restore it (only
  the widget's restore does); the user can send from its chat as
  from any archived topic's chat.
- (b) The topic's reply field is not in the loaded window: the
  draft is the topic's one draft, so the field shows the same text
  when the window later holds it.
A second click on the same question replaces the answer, as
everywhere. No notice: the click always has a visible result.

## Lazy folded runs (designer's ruling, 2026-12-15)

The user: a folded run row carries no step names and no step data.
- **Folded text.** Every ended run reads "Worked for N": N is the
  run's span, start to end, rounded up to whole seconds, so at
  least "1s". This replaces the names summary of a moment-only run
  and of a run with no timed step. If the record has no span at
  all: "Worked". Failed colour and "· aborted" stay, from the run's
  own flags. The row's height never changes while folded.
- **Open, while the steps load.** The click turns the fold mark in
  the same frame, and the working dots show in the row after the
  text, 8 px from it; no height is reserved and nothing below
  moves. The steps come in one frame, all of them, when they
  arrive; that is the only layout change, and the reader's anchor
  holds. A second click before they arrive folds the row again;
  the answer is kept for the next open.
- **Load failed.** The mark turns back, the dots go, and the row
  reads, after its text, "steps did not load" in the error colour.
  The next click tries again. No extra row, no button.
- **Rows that are open by kept state** load in the same way: folded
  look with the mark turned and the dots, then the steps in one
  frame.

## The top inset is paper (designer's ruling, 2026-12-15)

`--ko-inset-top` is 0 in Kido.app and in the browser today; only a
visual fixture sets it. Rule for when it is not 0: the strip from
the pane's top to the inset is always opaque `--ko-bg`, over the
pane's full width, in every view and whether a head is stuck or
not. No transcript row shows in it. One fixed strip, no state; the
layout, the heads and the landings do not change (they start at
the inset already). The same in the browser and in Kido.app. No
signal for a host that draws over the inset: a host draws on top
of the page, and the paper under it is right. A host that wants
rows to show through its own chrome is a new decision, not built
now.
- **Revised the same day, after reading docs/design-koa.md
  "Painting" ("Ready before shown"), and made one rule for the three
  lazy rows: a "Worked for" row, a standalone "compacted · LINE" or
  "branch · LINE" row, and a post's trailing-only disclosure.** This
  replaces "open, while the steps load" and "load failed" above.
  - While the details load, the row keeps its folded presentation
    whole: same text, same height, the fold mark not turned. Nothing
    is inserted and no size is reserved, because there is no box
    yet. If the answer is not there 200 ms after the click, the fold
    mark breathes (the page's `breathe` animation; with Reduce
    Motion: the mark at 35%, still). No dots: the three rows have
    only the mark in common, and dots in a text line would move the
    text sideways.
  - When the details arrive, the mark turns and the body appears in
    the same frame, complete; the reader's anchor holds and rows
    above do not move. A second click before that cancels the open.
  - On an error the row stays folded and the mark takes `--error`.
    Rows with text say it: "Worked for 58s · did not load";
    "compacted · did not load" (in place of the first line; the
    first line returns with a good load). The words are in
    `--error`. A post's disclosure has only the red mark, with the
    label "Did not load. Click to try again." The next click tries
    again.

## Topics list: five archived topics, then "show N more" (designer's ruling, 2026-12-15)

The user: "show last 5 archived topics by default and have 'Show
more'/'Show less' to expand/collapse".
- **Which five.** The first 5 archived rows in the list's order
  (newest activity). No archive time exists.
- **Also shown, beyond the five, in their place in the order:** the
  current topic, the owner of the shown child, the marked row, the
  row in rename, and a row with an unread count. During a hold
  (pointer or keyboard in the list, a drag, an edit) the set of
  shown rows is frozen with the order, so a row that the user has
  just archived stays until the hold ends.
- **The control.** One row after the last shown archived row.
  Folded: "show N more", N = the rows it hides. Open: "show less",
  after the last archived row. It shows only when it would hide 2 or
  more rows: with 6 archived, all 6 show and there is no control.
  Look: the archive/restore words' type (prose, `--fs-mini` /
  `--lh-ui`), `--faint-text`, main text on hover, pointer cursor;
  its text starts on the topic names' left edge; row height
  `--lh-ui`; no bar, no band.
- **State.** Page state, one for the page: kept across view
  switches, the narrow popup's open and close, and list updates; not
  across a reload. Nothing folds it but "show less".
- **Keyboard.** The arrows go over shown rows only. Control-Tab
  does not change: live topics only, as before (corrected
  2026-12-15; the first text named it with the arrows by mistake).
  The marked control has the hover look (`--ko-fg`), no bar or band.
  The control is the last stop of the arrows; Return or Space
  toggles. After "show N more" the mark goes to the first row that
  appeared; after "show less" it stays on the control.
- **Drag.** Hidden rows are no targets. A drag that rests on "show N
  more" for 600 ms opens the list; it stays open after the drop.
- **Narrow.** The line does not change; its popup is the same list
  with the same state.

## All topics: attachments in a topic's reply field (designer's ruling, 2026-12-15)

- **Chips.** A topic's draft attachments show in that topic's reply
  field (its newest group's, as the draft text): the dock's chips
  row, same component and states, inside the reply row above the
  text, with the dock's gap. The row is the same with and without
  focus (same chips, same height, the "×" too), so a focus change
  moves nothing. The dock's chips row shows the new-topic draft's
  chips only.
- **No attach button.** Paste and drop, as the dock.
- **Where a drop goes.** Pointer over a reply row: that topic, and
  the focus goes to that field. Over the dock: the bottom composer.
  Anywhere else: the field that has the focus, as today. One target
  is marked at a time, the one the drop would go to, and the mark
  moves in the same frame as the pointer's target.
- **The mark on a reply row.** Nothing is inserted (a hover must not
  move rows). The row takes its focused look (the topic's 9% band
  and full bar) and shows "Drop to attach" at its right end, out of
  flow: `--fs-ui`, `--secondary`, on the band's fill with `--s-4`
  of fill to its left, ending at the text measure. The dock's "Drop
  to attach" row and accent bar show only while the dock is the
  target.
- **Texts.** "a command takes no attachments" stands in the reply
  row's chips row, as in the dock: the user's own typing causes it.
  A transient ("Folders are not attached") shows in the dock's
  place, whichever field took the drop: a row that comes and goes by
  a timer must not stand in the chat's flow.

## All topics: new rows above a focused reply field (designer's ruling, 2026-12-15)

When rows enter above a group's reply field, the anchor of that
change is the field, if it has the focus and is in view: the field
and everything under it keep their place, and the rows above it go
up by the new height, in the same frame, as in a messenger while
the user types. In every other case (the field has no focus, also
with a draft, or is out of view) the anchor is today's: the rows
above stay and the field goes down. A change of height with no new
content is a fault in both cases.

## Run rows and the work line: no monospace (the user, 2026-12-16)

The user, on the work line and the run rows: "no monospace for tool
names and no monospace for tool args there". So step names, paths,
commands, durations and clock stamps inside a run row or the work
line are in the prose font at the row's size (durations with
tabular figures). This replaces the designer's earlier ruling that
paths and commands stay in the code font. Still code font: the
chevron mark, a step's output, message and widget times, and code
in a reply. The work line stands on an ending slot of the work
row's height plus an 8 px gap, so the chat's last line is 8 px
farther from it; the slot's height is the same with and without
work.

## The topics widget with one rail (approved 2026-12-16, as drawn in round 2)

Mockup: `topics-widget2.html` (the proposal above "Now", light and
dark, three states). The user's request: consistent fonts and spacing,
and one continuous left band that is gray, with a segment in the
topic's colour for the selected topic.

- Rail: one 2px line at the widget's left edge, from the first row to
  the last, through section labels and gaps. Colour `--line-color`.
  The rows have no bars of their own.
- Selected row: its 22px of the rail take the topic's colour, and the
  row keeps the 12% band. "all topics" selected: `--secondary` on the
  rail and the neutral 8% band. A shown subagent or job row: the same,
  in its topic's colour; its topic row then has no segment and no band.
- Type: one size and one family for every text of the widget,
  `--fs-small`/`--lh-ui` in the prose font: names, times, counts,
  "archived", "no topic", "show N more", archive and restore, child
  rows. Times and counts use tabular digits. Colours do not change.
- Rows: every row is `--h-row` (22px): topic, child, label, "show N
  more". Text starts at `--s-5` (12px) from the rail; child rows at
  24px plus 12px for each level. A section label has `--s-4` (8px)
  above it and no other offset.
- Not changed: order, marks, dots, archive behaviour, the narrow line.
  The narrow popup takes the same list.

Round 2 (2026-12-16, the user's wish; approved: "looks good"): "All topics" and
"Archived" (and "No topic") are headings: 13px semibold prose in a
26px row, flush with the rail's left edge, with no rail beside them
and no band. The rail runs only beside the rows of each group, so
there is one rail segment for each group. "Archived" has 12px above
it. "All topics" is `--secondary` at rest and `--ko-fg` when shown;
that colour is its only selected mark. The headings supersede the
label and "all topics" rules above.

## Popups: corners and padding (approved 2026-12-16 as drawn in `topics-popup.html`, with the inset row highlight)

The user: "we need to render popovers / modal with border radius" and
"need proper paddings". This supersedes "Popup surfaces are square".

- Every shared popup surface (`.ko-surface`, `.ko-popup`, the editor's
  tooltip) has an 8px radius (a new token `--r-popup`). Border and
  shadow do not change.
- A list popup (pickers, completion) has 4px (`--s-2`) padding on all
  sides; a row's selected fill is inset with it and has a 4px radius
  (`--r-chip`). Row height and text inset do not change.
- The topics popup has 8px (`--s-4`) above and below and 12px
  (`--s-5`) at the left and right. Headings, rails, bands and the
  time column all stand inside that inset: nothing touches the edge.

## The top line: Kido's strip, koa's title, the widget's heading (2026-12-16, the user asked to fix)

The user, on a screenshot of a koa pane beside the open sidebar: "need
to properly fix alignment on the top ... paddings of the sidebar are
not aligned with koa header (where topic) which is not aligned with
the topics widget's All Topics".

Measured on that screenshot (a 2000 px JPEG, so about 1 pt of error),
from the window's top: the strip is 40 pt, with the capitals of
"Kido" centred near 18.5 pt; "All topics" has its capitals centred
near 21 pt. Cause: koa's head is `--h-title` (36 px at the 13 px
base), which grows with the font size (44 px at the user's 16 px),
and the strip is 40 pt at every font size.

Rule (the strip's rule 4, extended into the page):

- koa's title head is as high as Kido's strip, 40 px at every font
  size, not `--h-title`. Wide and narrow; a narrow head row and a
  stuck group title are also 40 px.
- The capitals of the topic title, of a stuck group title and of the
  widget's "All topics" heading have their middle on the head's
  centre line, 20 px from the pane's top (after `--ko-inset-top`).
  Capital middle, not the line box's middle.
- The head's underline when scrolled is at the head's foot, so it
  continues the strip's foot line.
- The text sizes do not change. The widget's rows follow its heading
  as today. The sidebar's first row and the transcript's first row
  are not aligned to each other (their pitches differ).

## Inbox: All topics as threads (the user's request and answers, 2026-12-18; mockup `inbox.html`, not approved as a whole)

- "All topics" becomes "Inbox". The new-topic composer stands at the
  top, with its foot line.
- One thread for each live topic, newest activity first. A thread:
  the title, the user's last message cut to 3 lines, the unread
  replies (or, with none, the one last reply, gray, cut to 3 lines),
  a one-line "Reply" field.
- The user's answers: an unread reply has a 6px dot in the topic's
  colour at its left ("dot looks good"); a long unread reply is cut
  after some lines with a "more" control (the designer: 6 lines,
  "more" opens it in place and does not mark it read); a reply sent
  from a thread marks that thread read; a thread does not move when
  it gets a new reply.
- Nothing becomes read in the Inbox by scrolling; a click on a thread
  opens the topic view, where the usual rule marks it read.
- The designer's rulings, not seen by the user: the order is taken
  when the Inbox is shown and holds until it is shown again; a topic
  with no thread yet appears at the top; messages in a thread go
  oldest to newest; a working topic shows a work line in its thread;
  no "Latest" and no "new messages" divider in the Inbox.

- Round 2 (the user, 2026-12-18): the 6-line cut is approved. The
  widget's live topics are segmented by the date of their last
  activity: no header for today, then "Yesterday", "16 Dec", and so
  on. A date row shows "archive all" at its right on hover. The
  designer's rulings, not seen by the user: the date row is 22px in
  `--faint`, 8px above it, text at the topics' 12px inset, the rail
  runs through it; "archive all" is `--secondary`, lowercase, and
  skips working and waiting topics; times in a dated section show
  the clock time, because the header gives the day.

- Round 3 (the user, 2026-12-18): the widget has no left rail at all;
  topic names, date headers and the "Inbox" and "Archived" headings
  share one left edge. Open (the designer's proposal): the shown
  topic keeps its 12% band, which hangs 8px outside the text edge on
  both sides, with no bar.

- Round 4 (the user, 2026-12-18): widget topic names are bolder; the mockup uses weight 600 at the same 11px size.

- The user, 2026-12-18: "archive all" acts at once; the Inbox threads stay one list with no date headers; weight 600 for widget names is right.

- Round 5 (the user, 2026-12-18): the shown topic in the widget has the 12% topic tint as its band and a 2px bar in the topic colour at the band's left edge; the band hangs 8px left of the names, so no name moves.
  The shown topic's name keeps its topic colour (the user: "why change topic name color?"); this supersedes the main-text colour for the shown row.
- **Approved for implementation by the user, 2026-12-18 ("yeah ok,
  works, let's implement this").** The active "Inbox" heading keeps
  the text-colour mark only (`--ko-fg` shown, `--secondary` not
  shown), with no band or bar; this is the designer's reading of
  "works".

- Round 6 (2026-12-18). The user: a reply sent from a thread switches
  to that topic's chat (supersedes "replies remain in All topics").
  The send follows the new-topic rule: switch first, then the slide,
  measured from the topic view's composer. The designer's proposals
  for the parts not covered (mockup `inbox.html`, states 1-5; not
  approved):
  1. Waiting topic: a 22px row "Question TITLE" with the waiting
     mark, in the work line's place; a click opens the topic. "Reply"
     stays.
  2. Reply options in a shown reply work in place: they fill the
     thread's Reply field and focus it; no send, no switch. Options
     below the 6-line cut work after "more". Clicks on an option, a
     link, "more", a code copy control and the Reply field do not
     open the topic; every other click in the thread does.
  3. Waiting messages: the existing gray row, after the work line and
     before Reply, cut to 3 lines; take-back as today. Attachments:
     chips above the reply text of the thread's field; the top
     composer holds the new-topic chips. The folded last user message
     shows no thumbnails.
  4. Narrow: the pinned line reads "Inbox", or the name of the thread
     being read; the composer is the first row under it and scrolls
     with the list; focusing the composer by key scrolls to the top.
     The popup holds the wide widget's list: no rail, date rows with
     "archive all", weight 600 names, tint and bar for the shown
     topic. Wide: the thread title sticks at the pane's top as today.
  5. Widget children: under the shown topic, 12px indent per level,
     5% tint, the bar continues at 35%; other topics keep their dots
     after the name; unfiled children follow the live topics under a
     gray "No topic" row in the date rows' style.
- Rulings for the unit's questions (the designer's, 2026-12-18): the
  thread title sticks as today; a waiting topic's dialog shows only in
  the topic view; "archive all" uses the single archive control's own
  test; a never-used topic belongs to today; "Inbox" has no count; the
  thread's work line is plain and has no disclosure, and work with no
  topic does not show; find opens a cut for a match and does not mark
  it read; each message keeps its time; the topic chat keeps its
  divider and landing.

- Round 7 (the user, 2026-12-18): "we don't need working indicator on Inbox at all". No work line in a thread and none for the Inbox as a whole. The waiting-question row (state 1) and waiting messages stand directly before the Reply field.

- Round 8 (the user, 2026-12-18): no question row in a thread ("there's no question from agent possible"). State 1 of round 6 is removed; the remaining states are numbered 1-4 in the mockup (reply options, waiting message and chips, narrow, widget children).
- The user, 2026-12-18 ("2. ok"): reply options in a thread are approved as proposed (the designer reads "2" as state 2 of the five-state list, sent before the renumbering).

- Round 9 (the user, 2026-12-18): waiting messages (steer, follow-up) are not rendered in the Inbox; a send switches to the topic, where they show. Attachment chips in a thread's Reply field stay a proposal.
- The user, 2026-12-18 ("4. ok"): the narrow form and its popup are approved as proposed, with the composer first under the pinned line and scrolling with the list.
- The user, 2026-12-18 ("5. ok"): the widget children are approved as proposed. Every part of the Inbox design is now decided.

- Round 10 (the user, 2026-12-18; supersedes round 9): waiting messages are rendered in an Inbox thread ("it's possible to see steers/followups in topics so we render them ok"): the existing gray row with its "steer" / "follow-up" label, cut to 3 lines, after the replies and directly before the Reply field; take-back as today.
- Round 11 (the user, 2026-12-18: "make alignments and gaps are
  consistent"). One system, measured on the mockup at 2x:
  - Left: every text in the main column starts on the measure's text
    edge (composer placeholder, thread title, user band text, reply
    text, "more", waiting row, Reply field). The caret takes no
    width. Bars and bands run to the pane edge. The unread dot is
    6px, centred 10px left of the text edge, on the first line's
    middle.
  - Right: one time column, 64px wide, right-aligned; the title's
    time, each message's time and "steer"/"follow-up" end on the same
    edge as the composer foot's directory. Text wraps before the
    column, the same for every row.
  - Vertical: title to band 6; between any two rows of a thread
    (band, reply, waiting row, Reply field) 10; "more" directly under
    its text; thread to thread 28, and composer to first thread 28.
    Bands and the Reply field share 6px padding above and below one
    text line (32px for one line).
  - Widget: every text on one left edge; times and counts on one
    right edge; rows 22px; 8px above a date row and above "Archived".
    The "Inbox" heading has its middle on the composer's first line
    (the head's centreline rule).
- Round 12 (2026-12-18; the user's demo finding: the widget jumps
  between the Inbox and a topic view). The designer's ruling: the
  widget has one top in every view. In the wide Inbox the composer
  band starts at the pane's top with no lead, and its top padding
  puts the middle of its first line on the head's centreline, with
  the topic title and the "Inbox" heading. Archived rows in the
  widget read day first ("4 Nov"), as the date rows.
- Round 13 (the user's demo finding, 2026-12-18: "I don't like how we
  show the message cut, maybe need to add gradient?"). Every cut
  message fades: an alpha mask over the last line height of the cut
  box, linear to transparent; no ellipsis, no clamp. Only a message
  that overflows gets it. "more", the time, the dot, the bar and the
  band's fill are outside the mask. The numbers are the designer's.

- Round 14 (the user, 2026-12-18; supersedes round 13's fade, which
  the user rejected in the demo). Mockup `inbox-cut.html`, option C:
  "C is good but let's use lesser font and just "show more"". A cut
  message stops after its last whole line at or under the limit (3
  lines: the user's last message and the read reply; 6 lines: an
  unread reply); no fade, no ellipsis, no count. Under it stands
  "show more", lowercase, in the link colour, at `--fs-mini`. The
  designer's rulings: all three cuts get it; it opens the message in
  place, does not mark it read and does not open the topic; no "show
  less"; when no whole line fits, the cut is at the limit itself.
- Round 15 (the user, 2026-12-18): a reply sent from a thread's Reply
  field slides from that field's place, not from the bottom composer.
  The designer's rulings: the start is the top of the field's first
  text line at send; the view switches in the same frame; only the
  sent row travels (translateY, up or down, none under 8px), with the
  send-slide tokens and the travel as the distance; all other rows
  stand in place; clipped to the scroller, under head and dock; no
  travel under Reduce Motion; the same from the Inbox's top composer.
- Round 16 (the user, 2026-12-18: "can we put link to inbox left to
  the topic title"). The designer's form: `Inbox › TITLE` on the
  title line, wide and narrow; "Inbox" at the title's size, weight
  400, `--secondary`, `--ko-fg` with an underline on hover; "›" faint;
  "Inbox ›" never truncates, the title truncates; under 6ch of title
  room "Inbox" becomes "‹" alone. Not in the Inbox, the wide new-topic
  state or a subagent view. No new shortcut. Round 14's cut is
  approved on the build.
- Round 17 (the user, in the demo, 2026-12-19; supersedes parts of
  round 16): the topic view's title line has no bar at its left edge;
  "Inbox" in the breadcrumb has the title weight (600), gray, so the
  word has the same box as the Inbox view's own "Inbox" in the narrow
  pinned line. "›" stays weight 400 and faint.
- Round 18 (the user's demo finding, 2026-12-19: the narrow pinned
  line must not fall back to "Inbox" between threads). The designer's
  rule: the line names the last thread whose title has reached the
  line; it keeps that name through the gap to the next title; it
  reads "Inbox" only above the first title.

## Scroll edge: a shadow under a top surface while content is behind it (options, not chosen; 2026-12-19)

The user's request: the topic title line, the Inbox's sticky thread
header and the narrow pinned line get a shadow on scroll, not only
the 1px line. Mockup: `mockups/scroll-edge.tsx` with
`mockups/scroll-edge.css` (the proposed shared style, `.ko-scroll-edge`
with `data-edge` and `data-scrolled`). Options: today's line; A, line
and 6px of shade; B, line and a 16px shadow with a fast fall-off; C,
that shadow with no line; D, line and a 4% tone on the surface.

Research (from one web search's summaries; the pages were not read):

- Platform. macOS shows a hairline separator under the toolbar only
  while content is scrolled under it, and newer macOS uses a soft
  "scroll edge" in place of a drop shadow. Material 3 does not use a
  shadow for the top app bar on scroll: the bar takes a tonal surface
  colour ([Material 3, applying elevation](https://m3.material.io/styles/elevation/applying-elevation)).
- Shape. One blurred shadow looks like a gray box. A natural shadow
  is several layers with growing blur and falling alpha
  ([Ahlin's layered method, via Gammon](https://bengammon.co.uk/smooth-realistic-shadows-in-css/)),
  and its colour comes from the surface's own hue, not pure black
  ([Comeau, shadow palette](https://www.joshwcomeau.com/shadow-palette/)).
  The mockup gets the same fall-off from an eased gradient: 9%,
  4.5%, 1.8%, 0 of the text ink.
- Dark. A black shadow has almost no contrast on a dark surface;
  systems use a lighter surface tone or a light hairline there
  ([Material 3](https://m3.material.io/styles/elevation/applying-elevation)).
  The mockup uses black at four times the light alpha in dark and
  keeps the line; the shadow is still faint, the line carries it.
- Cost. A `box-shadow` that changes on scroll repaints; a
  pseudo-element with a fixed gradient whose `opacity` changes is
  composited ([Ahlin, how to animate box-shadow](https://tobiasahlin.com/blog/how-to-animate-box-shadow/)).
  The mockup uses that: no blur, no `box-shadow`, 120ms opacity as the
  line has today, none under Reduce Motion. A scroll-linked fade
  (`animation-timeline: scroll()`) is possible in current WebKit
  ([caniuse](https://caniuse.com/scroll-driven-animations)) and is
  not used: the existing rule is on or off.

Chosen (the user, 2026-12-19): **B**, the line and the 16px shadow.
The rule is `.ko-scroll-edge[data-edge="long"]` in
`mockups/scroll-edge.css`: the 1px line stays; under it a 16px
gradient of 9%, 4.5% at 25%, 1.8% at 55%, 0 of the text ink (black at
four times those alphas in dark); both fade together in 120ms, none
under Reduce Motion; on the three surfaces only while content is
behind them.
- Round 19 (the user, relayed 2026-12-19; supersedes the "Inbox ›"
  breadcrumb and round 17's bold word): the Inbox header shows the
  agent's session name ("koa" when unnamed) in place of "Inbox"; a
  topic view shows "‹ TOPIC". Designer's details: the name has the
  look of the old "Inbox" title and truncates at its end; the widget
  heading stays "Inbox". "‹" hangs left of the text edge (ink ends
  about 6px before it), title size, weight 400, secondary, foreground
  on hover or focus; its hit box is the side inset at full line
  height; accessible name "Inbox"; no compact form.
- Round 20 (the user's correction, 2026-12-19): a topic header reads
  "‹ AGENT / TOPIC". Designer's details: the agent name is on the text
  edge with one box in the Inbox and topic headers (600; foreground in
  the Inbox, secondary in a topic); "/" is regular and faint; "‹" and
  the name are one link to the Inbox; the name shortens first, then
  drops with "/" when the topic has under 6ch. Open with the user:
  whether the wide Inbox gets a title line with the agent name (ruled
  no for now).
- Round 21 (2026-12-19): the user's test "the agent name's box
  identical in both views, wide and narrow" is read as: the wide
  Inbox gets a title line with the agent name (in flow, not sticky),
  and the composer follows below it with normal padding. This
  supersedes round 12's composer-at-the-pane-top and round 20's open
  point. The reading is the designer's, reported to the user.
- Round 22 (the user, 2026-12-19): the agent name in every header
  has an "@" prefix. Designer's details: "@" is one run with the
  name (its colour and weight in each state); the truncation minimum
  is "@" plus 4 characters plus "…".
- Round 23 (the user, 2026-12-19; supersedes round 18's in-place
  swap): in the narrow Inbox the next thread's title pushes the
  current name up and out of the pinned line, linked to scroll.
  Designer's details: the strip, its right marks, line and shadow
  stay fixed; only the name slides in a clipped slot; "@AGENT" is
  pushed by the first title the same way; a name holds through the
  gap until the next title arrives.
- Round 24 (the user, 2026-12-19): in the narrow layout the chat
  takes the full pane width; wide is unchanged. Designer's details:
  no measure cap, slot or gutter; surfaces run edge to edge; text
  keeps the 20px inset on both sides, and the time column and right
  marks end 20px from the right edge.
- Round 25 (2026-12-19; corrects round 23): the narrow push copies
  wide exactly. A name leaves with its thread's end (the bottom of
  the Reply field), the slot is empty through the gap, and the next
  title enters in flow. The strip, marks, line and shadow stay fixed.
- Round 26 (the user, 2026-12-19): an archive/restore control beside
  the topic name in the topic header and the Inbox thread titles,
  shown on hover, with no shift of the name. Designer's details: the
  widget's lowercase "archive"/"restore" label after the name in an
  always-reserved slot; hover target is the title row; a focusable
  button named "Archive NAME"/"Restore NAME"; always shown without
  hover; an archived thread leaves the Inbox at once with rows above
  held; a topic view stays and shows "restore"; not shown where the
  widget does not offer archive.
- Round 27 (the user, 2026-12-19): in the narrow form, a small
  chevron after the header name whose click opens the topics popup,
  as Kido.app's session title has. Designer's details, from
  `app/App/Sidebar.swift`: "⌄" in the code font at 13/14 of the title
  size, faint, text colour on hover or while open, 6px after the
  name, centred on the x-height; after TOPIC in a topic view, after
  "@AGENT" or the thread name in the Inbox; outside the cut and never
  dropped; before the archive control; no rotation; part of the
  name's button.
- Round 28 (the user, 2026-12-19): no monospace for any date or time
  label in Koa, and each has a tooltip with the exact local date and
  time. Designer's details: prose family at the present sizes and
  colours with tabular digits; the words in the time column
  ("steer", "queued") change with it; the 64px column and the
  first-line baseline rule stay; the tooltip is Intl `dateStyle:
  full, timeStyle: short` (headings: date only); durations excluded.
- Round 29 (the user, 2026-12-19): in wide, the scrolled header's
  line and shadow must not end with a hard cut at the chat column's
  right edge. Designer's details: they overhang 16px into the 20px
  gap before the widget and fade linearly to nothing over that
  overhang (one horizontal mask); the fill does not extend; the left
  end stays at the pane edge; narrow has none.
- Sidebar alignment (the user, 2026-12-19, unit "sidealign"): the top
  edge of the docked sidebar's first row is at the y of the bottom
  line of Koa's topic header. Designer's details: one app constant,
  the pane header height (40pt), sent as `--ko-header-height`; the
  list's top is the docked pane's top plus that height, never above
  the safe area; it holds for every pane kind, both sidebar modes and
  fullscreen, not for the floating sidebar.
- Correction to round 29: the gap before the widget is 16px
  (`--s-6`), not 20px. The overhang is the gap minus 4px (12px),
  derived from the token, with the fade over all of it.
- Correction to round 28: the fixed 64px time column exists only in
  the Inbox. In the topic view the time stays a content-sized float
  (prose, tabular digits), with no row getting less text width than
  before.
- Round 30 (designer, 2026-12-19; narrow push details): an incoming
  thread name is the in-flow title until it lands: whole at every
  offset, on an opaque paper box of its own line-box size above the
  strip's line and shadow, with its unread count riding with it and
  no chevron. At the landing frame the count goes and the chevron
  appears. Only the row's time goes behind the strip.
- Round 31 (the user, 2026-12-19; supersedes rounds 23, 25 and 30):
  in the narrow Inbox a title never crosses a header line. The header
  is the wide stuck title: the surface with its name, line and shadow
  is pushed up by its thread's end; nothing is at the top through the
  gap; the next title arrives in flow and becomes the header when it
  reaches the top. Designer's detail: only the right marks stay
  fixed, on a paper backing of their own size.
- Correction to round 31 (designer, 2026-12-19): the right marks are
  not fixed. They are part of the header unit and ride with it; in
  the gap nothing is at the top. A fixed mark needed a backing that
  notched the header's line, and without the backing the moving line
  crossed the marks' text.
- Final review of the Inbox unit (2026-12-19). From the user's demo,
  not ruled here: in the narrow Inbox a chevron in the left inset
  ("›" closed, "⌄" open) toggles the topics popup and "@AGENT" is
  plain text; the Inbox's thread order is the widget's live order.
  One finding sent: the open chevron's ink centre must equal the
  closed one's (it sat 4.75pt lower).
- Header chevrons (designer, 2026-12-19, unit "koa-tweaks"; replaces
  round 27's glyph): all header chevrons are the one "‹" glyph,
  rotated. Every form has its ink centre on the x-height centre of
  the title text, which is where the unrotated "‹" sits. Rotation is
  about the ink centre. The forms that share the left slot ("‹", "›",
  "⌄") are ink-centre aligned at text edge − 8.25px, so a toggle
  turns in place. The name's popup chevron is 6px after the name.

## The working chip, Latest and the dock's edge (the user asked and chose, 2026-12-20; mockup `work-chips`)

The user's request: the working indicator and Latest are chips on one
line, working at the left and Latest at the right. The working chip
shows only the typing dots, the topic names and the duration, with
one font and one spacing. Each topic name has its topic's colour; one
turn can have several topics. A topic view that is scrolled up has
the header's line and shadow.

Mockup: `mockups/work-chips.tsx` (page), built with
`UI=<webview/ui> mockups/build.sh work-chips`. Seven states, light
and dark.

Pieces:

- `mockups/pill.tsx`, `pill.css`: **Pill**, proposed for `webview/ui`.
  One button on a row-high surface: `--h-row` high, ends round, 1px
  `--line-color` edge (the strong line in dark, no shadow there),
  paper fill, `--s-4` side padding, `--s-3` between its parts,
  `--fs-small` prose text in secondary ink, text ink on hover and
  while its popup is open.
- `mockups/work-chip.tsx`, `work-chip.css`: **WorkChip**, **LatestChip**
  and the `.koa-chips` line, proposed for `koa/page` as presentational
  components. They replace `.koa-work-line` and `.koa-latest`. The
  data is `Work`: a turn or a command with a list of topics, or a
  compaction. Today `WorkLine` in `koa/page/work.ts` has one optional
  topic; it needs the list (state binding: the feed's live turn).
- Used as they are: `Band`, `FootCells`, `Meter`, `TopicTitle`,
  `ToggleWords`, `ko-dots`, `ko-count`, `ko-popup`, `ko-scroll-shadow`,
  the topic colours, and `.koa-work-step` of `koa/page/dock.css` for
  the step rows.

Rules:

- **The line.** One row over the dock, `--h-row` plus `--s-3` above
  and below. The working chip is at the left, Latest at the right.
  The first ink of the working chip (the dots) and the last ink of
  Latest are on the chat's text edges; the chip boxes hang outside by
  their padding and edge.
- **The working chip.** Dots, topics, time, in that order. No word
  "Working", no step name, no step summary, no +N of live steps.
  Topic names are weight 600 in `--ko-topic-ink`, with a faint comma
  between them. At most two names; more is `+N` in secondary ink. A
  name that does not fit is cut at its end; the dots, `+N` and the
  time never shrink. The time has tabular digits. A turn with no
  topic shows the dots and the time. A compaction shows the word
  "compacting" in the topics' place. In a topic view the chip still
  names the topic, so the chip is the same in the Inbox and in a
  topic.
- **Latest.** `↓ Latest`, or `↓ N new` with the count in the unread
  ink, as today. It is in the line only while the chat is scrolled
  up; the working chip does not move when it comes or goes.
- **The steps.** A click on the working chip opens the steps in a
  shared Popup over the chip, left edges equal, eight rows high at
  most, newest at the bottom. This replaces the full-width list over
  the chat (the user's choice).
- **The chips float.** The line has no surface: the chat shows
  between and around the chips, and only a chip takes the pointer.
  Each chip has its own paper fill. The chat's end reserve has the
  line's height, so at the end of the chat the chips stand on empty
  paper and nothing shifts. (The user's choice, over a strip of
  paper.)
- **The dock's edge.** While chat is behind the dock (the view is
  scrolled up), the top of the composer has the header's 1px line and
  the 16px shadow of
  `scroll-edge.css`, turned upward, with the same 120ms fade and the
  same Reduce Motion rule. At the end of the chat there is no line
  and no shadow. The header keeps its own rule.

The user's choices (2026-12-20): the chips float; a click on the
working chip opens the steps as a popup; two names before `+N`.
Designer's ruling, not reviewed by the user: the chip names the topic
in a topic view too.

Rulings for the unit (the designer, 2026-12-20, on workchips-mgr's
questions; not reviewed by the user):

- **Keys.** No key opens the popup. The working chip is no Tab stop,
  as the work line was, and a click on it leaves the focus in the
  composer. The popup takes no focus and has no arrow keys; its rows
  are not controls; the wheel scrolls it. One key changes: while the
  popup is open, Escape closes it and does nothing else. It comes
  before the abort of a command and the stop of the run, so a reflex
  Escape does not stop work.
- **The popup is transient.** It closes on a second click on the
  chip, on a pointer-down outside the popup and the chip (the click
  still does its own action, so a click on Latest closes the popup
  and goes to the end), on Escape, when the working chip goes (the
  work ends, a question shows), and on a change of view. It does not
  open again by itself: open or closed is no page state now. It
  stays open while the user types or scrolls the chat. While open it
  follows the steps live and stays at its newest row unless the
  reader scrolled it.
- **A question, the switch confirm, the exit.** The working chip is
  hidden, as the work line was, and an open popup closes. Latest
  keeps today's rule and its place at the right. The edge is on the
  top of the dock, whatever the dock shows.
- **Views.** The Inbox has no chips line (no work line and no Latest
  there, the user's decisions). A subagent view has the same line; it
  has no topics, so its chip shows the dots and the time, and its
  popup shows its steps. A job view has no working chip and no popup,
  as it had no work line; Latest and the edge follow today's rules
  there. A `!` command alone and a compaction alone show as in the
  mockup: the dots, the topic that the work joins when there is one
  (a compaction: "compacting"), the time.
- **Narrow panes.** The line never wraps, and Latest never changes.
  Names are cut first, down to `3ch` each. When the line is narrower
  than 300 design px, the chip shows no names and no `+N`: the dots
  and the time. The popup is at most the pane's width less the 8px
  inset on each side; a step's summary is cut at its end, and its
  time or dots keep their place.

Ruling after the captures (the designer, 2026-12-20): a cut name
keeps WebKit's unused room after its "…" (up to one glyph) before
the comma or the time. No workaround and no measuring; the comma
stays faint and outside the name. The captures of the unit were
approved for recording; the page's two-topic state is checked again
when the host gives the turn's topics.

The user at the demo (2026-12-20): in the wide layout the dock's
edge has the header's right overhang and fade (approved by the
designer in light and dark).
