# kodiff: the review page (2026-12-07; the user decided the points under "The user's decisions", the rest is the designer's)

`mockup.html` beside this file: a State menu, Width (1100, 760,
440), Dark, and a box that draws the pane's hover toolbar. A link
can carry `#s=<state>&w=<width>&dark`. Everything here is the
designer's proposal for the user's review. No product code exists.

The code area stands for `@pierre/diffs` and the tree for
`@pierre/trees`; the mockup draws their look by hand, with the
pane's theme colours (kido-light, kido-dark). Their real chrome
can differ in details; the rules below are for what kodiff adds
around them. Dimensions are CSS px.

## Layout (the second version; the user: "too much wasted space")

The first version had a 44 px header, a 44 px bottom bar and files
as cards with margins. They are gone: the page is the tree column
and the diff, edge to edge.

- **Tree column**, 232 px, on a 4% fill, the pane's full height.
  - Top: the source in the code font at 600, 12 px (the range as
    the user typed it, or "patch from stdin"); under it, 11 px
    secondary: the directory (a range only) and the totals, "8
    files +441 −424 · 2 viewed".
  - A filter field (`/`), then the paths with empty directories
    flattened. A file's row, 22 px: name; a check when it is
    viewed; the comment count (an accent pill); `+n −n`; the
    status letter A, M, D or R in its colour. A deleted file's
    name is struck through. A rename shows "old → new". The row of
    the file at the top of the diff's scroll is selected.
  - Foot, with a hairline above: Split | Stacked, then **Review
    4…** (primary; the number is the count of comments not sent;
    "Review…" and off with none; "No comments" or "4 sent" at the
    foot's left then).
- **Diff**: every file in one scroll, in the patch's order, from
  the pane's top edge to its bottom edge, with no margins. A file
  has a header of one code row's height, with no gap between files.
  The header sticks to the top while its file is in
  view, then the hunks, with "N unchanged lines · Show" between
  them; a hairline ends the file. The header's content is at its
  LEFT: fold chevron, status, path with the name at 600, `+n −n`,
  Viewed, the comment button with the file's comment count. Its
  right end has nothing, because Kido draws the pane's hover
  toolbar and the find bar over the pane's top right (207 px).
- Code lines are 19 px high.
- **Split or stacked**: split is the default from 700 px of pane
  width; under it the layout is stacked and the switch is not
  shown. A file that is only added or only deleted is always one
  column. The choice is kept in the webview's storage.
- **Narrow**, under 560 px: no tree column. A 36 px bar at the top
  has "Files 8" (opens the same tree as a menu over the diff), the
  source, and Review 4…; its right 207 px are empty.
- The error pages have the same 36 px bar with the source only.

## Comments

A comment is one note of the user for the agent: a file, a side
(old or new), a first and a last line, or the whole file, and its
text (Markdown, sent as typed). It has no author, no replies and
no resolved state.

- **Start, pointer**: a + button shows at the number of the line
  under the pointer; a click starts a comment on that line. A drag
  over the numbers, or a Shift-click after a click, selects a
  range in one file and one side; the composer opens under its
  last line. The file header's bubble button starts a comment on
  the file.
- **The composer** is an annotation under the line (the first
  annotation under the header for a file): 620 px at most, the
  accent border and ring, a label ("Line 6", "Lines 115–117", "On
  the file"), the text, then Cancel and Comment. Command-Return
  adds. Escape cancels; it asks only when there is text. The
  range's lines have a 14% accent tint while the composer is open.
- **A comment in place** is a card under the last line of its
  range: label, text. A 2 px accent bar at the numbers marks its
  lines. Edit and Delete are at the card's right, always shown. Edit turns the card into the composer (Save). Delete asks
  nothing; a toast offers "Comment deleted · Undo" for
  5 s.
- Several comments can end on one line; they stand in the order
  they were made. A comment on a folded file or in a hidden
  context opens that part when the user goes to it.
- Comments live for the page only (the user, for now): closing
  the pane drops them. With comments that are not sent, a close
  from kodiff's own Close asks first.

## Review (the second version; the user: no dialog, a comments-only mode, a Send button with an agent menu)

States 4a to 4d. The review card of the first version is gone,
with its summary field and its "what the agent gets" box.

- **Comments 4** is a switch at the tree's foot (in the narrow
  bar: after Files). On, the diff shows only the files that have
  comments, and of each file only: its file comments, and for each
  hunk with comments one "@@ lines 115–117" line, the commented
  lines with two lines before them, and the cards. Everything else
  is as in the full diff: Edit, Delete, a new comment on a shown
  line. Off brings the whole diff back at the same file. The key
  is `r`. With no comment the switch is off and cannot go on.
- **Send to @kido-main** is a split button under the switch, the
  tree's full width (narrow: "Send" in the bar). The button sends
  every comment that is not sent, from either mode. Its arrow
  opens a menu: the agents of this ko window, then the other
  agents of the session, each with its state, the chosen one
  marked; a line; **Copy as Markdown**. A choice of an agent sends
  to it and makes it the button's agent ("Keyboard").
- The agent at the start is the nearest: the palette's Prompt
  rule. The page keeps the user's choice.
- No agent in the session: the button says "No agent" and is off;
  the arrow's menu has Copy as Markdown only.
- No comment: the button is off.
- **What is sent**: one Markdown message: a first line with the
  source and the directory, then for each file a heading with its
  path and each comment as its place ("Lines 115-117 (new):"), the
  lines quoted with their +/− marks (12 at most, then "… N more
  lines"), and the text. Copy as Markdown copies the same text.
- **After Send**: a toast "Sent 4 comments to @kido-main"; the
  comments stay at 70% with "sent 14:02" and are not sent again;
  the foot says "4 sent to @kido-main 14:02" in the button's place
  until there is a new comment. kodiff stays open. A refused
  delivery is a toast with the reason and Retry; an uncertain one
  says "may have arrived; not resent" and offers Copy.

## Deleting a comment (the user asked how)

Every card has **Edit** and **Delete** at its right, always shown
(secondary tone; Delete goes red under the pointer). Delete asks
nothing; a toast offers "Comment deleted · Undo" for 5 s. With the
keyboard: `]` and `[` go to a comment, `e` edits it, Backspace
deletes it, `u` brings it back. A sent comment can be deleted too; that only removes
it from the page.

## Files without a text diff, and errors

- A deleted file and a large file (proposed: over 400 changed
  lines, and lock files) start folded: the header says "deleted ·
  40 lines · Show" or "792 changed lines · Show".
- A rename with no change: one line, "Renamed with no change in
  its content." A binary file: "Binary file, 184 KB. No text
  diff." Each takes a comment on the file.
- An empty diff, a bad range, no repository, and input that is not
  a patch: the header with the source, then a centred page with a
  title, one sentence, git's or the parser's own words in a box,
  and Close. The pane stays open so the user reads the reason.

## Viewed (the user asked; the details are the designer's)

State "1c".

- Each file's header has a "Viewed" box before the comment
  button. Checking it folds the file; unchecking opens it. A
  viewed file can be opened again by its chevron and stays viewed.
- In the tree the file's name, counts and status go to 50%, with a
  check before the counts. The header's totals add "· 2 viewed".
- A viewed file's comments stay, show in the review and are sent.
- The marks live for the page, as the comments do.
- `v` marks the file at the cursor; `j` and `k` still stop on
  viewed files.

## Keyboard (the user: "the app should work completely without mouse")

States 6a to 6c. The user approved the first key list as the right
direction, then chose `j k` for lines, vim-style, with other keys
for files (2026-12-07); `J K` for files and the rest are the
designer's and not reviewed. kodiff has no text field
but the composer and the filter, so letters are commands.

**The cursor.** The diff always has a cursor: one row, and in the
split layout one side (old or new). A row is a code line, a file's
header, a file comment, a comment band, or an "N unchanged lines"
row. A code line under the cursor has a 1 px accent line above and
below, on its side only, and its number at full strength, 600. A
comment under the cursor has a 1.5 px accent outline; a header or
an "unchanged" row has the 8% fill. At the start the cursor is on
the first changed line of the first file. The scroll keeps the
cursor in view, with four lines of room and under the sticky
header. A click puts the cursor on the row; the pointer's hover
does not move it.

| Key | In the diff |
| --- | --- |
| `j`, `k` (also Down, Up) | The next, the previous row (the user: vim-style). |
| `h`, `l` (also Left, Right) | Split layout: the old, the new side. On a file's header: fold, unfold. |
| `n`, `p` | The first line of the next, the previous hunk. |
| `J`, `K` | The next, the previous file's header. |
| `]`, `[` | The next, the previous comment. |
| Control-D, Control-U | Half a page down, up (the user: vim-style); the cursor goes with it. |
| `g`, `G` | The first, the last row. |
| `V`, then `j`, `k` (also Shift-Down, Shift-Up) | `V` starts a range at the cursor; moving grows or shrinks it. Shift with an arrow does both at once. Grow or shrink a range from the cursor: lines of one hunk and one side. The range has the 14% accent tint. |
| Escape | Drop the range. With no range: nothing. |
| `c` | Comment on the cursor's line or on the range. On a header: on the file. |
| `C` | Comment on the cursor's file. |
| Return, Space | The row's action; Space never scrolls (the user). A code line: the same as `c`. A header: fold or unfold. An "unchanged" row or a folded file's "Show": show the lines. A comment: edit. |
| `e` | A comment: edit. |
| Backspace, Delete | A comment: delete it. The cursor goes to the line it was under. |
| `u` | Bring back the comment that was deleted last, while its toast shows (5 s). |
| `v` | Mark the cursor's file as viewed, or not viewed. Marking moves the cursor to the next file's header. |
| `s` | Split or stacked (from 700 px). |
| `r` | Comments only, or the whole diff. The cursor stays on its row if it shows, else it goes to the nearest comment. |
| `/` | The files' filter. |
| `t` | The tree, at the cursor's file; a hidden tree opens as the floating tree, and `t` again closes it ("Hiding the tree"). |
| `T` | Hide or show the tree's column, where the width permits a column. |
| `S` | The Send menu. |
| `y` | Copy as Markdown; a toast says "Copied". |
| `?` | The list of keys, as a card; Escape closes it. |
| `q` | Close kodiff. With comments that are not sent a toast says "4 comments are not sent. q again closes."; a second `q` in 3 s closes. |

Long lines wrap unless Wrap is off ("Wrap", at the end of these
notes).

**The composer** takes every key as text. Command-Return adds (or
saves); the cursor is then on the new comment. Escape with no text
cancels; with text, the composer's foot says "Discard the comment?
Escape again discards, any other key goes on". Tab goes to Cancel,
then Comment. After a cancel the cursor is on the line it was on.

**The filter** (`/`): typing filters the tree. Down puts the
tree's cursor on the first match; Return goes to the first match in
the diff, its header at the top of the view, and the keys go back to
the diff (the user, 2026-12-12); Escape empties the filter and goes back
to the diff's cursor. While the tree is hidden, `/` opens the
floating tree with the filter in focus.

**The tree** (`t`, or Down from the filter): `j` and `k`
(or Down and Up) move over the rows; `h` and `l` (or Left and
Right) fold and unfold a directory;
Return goes to the file in the diff, with the cursor on its
header and the header at the top of the view (also on a click), and the keys go back to the diff; `v` marks the file;
Escape goes back to the diff's cursor without a move. The tree's
cursor has a 1 px accent line above and below its row; the row of
the file in view has its bar and its 12% fill ("Fewer surfaces").

**The Send menu** (`S`): it opens at the button with the chosen
agent marked. Up and Down move; Return sends to the marked agent
and keeps it as the chosen one, or copies on "Copy as Markdown";
Escape closes. This changes the menu's rule for the pointer too:
a click on an agent in the menu sends to it. The button itself
still sends to the agent it names. With no comment to send `S`
does nothing.

**Tab** goes over the regions for a user who does not know the
letters: the diff (at its cursor), the tree's filter, the tree,
the Comments switch, Split | Stacked, the Send button, its arrow.
Every one of them works with Space or Return.

**Find**: Command-F is Kido's find bar over the page's text (not
checked in a pane).

**For a screen reader**: the diff is one composite with a roving
focus on the cursor's row. A code line is read as its side, its
number, "added", "deleted" or "unchanged", then its text; a
comment as "comment on lines 115 to 117", its text, and "sent" if
it is. Toasts are a polite live region. The split button is two
buttons, "Send review to @kido-main" and "Choose an agent".

## The user's decisions (2026-12-07)

1. All files in one scroll.
2. A comment is a single note: no replies, no resolved state.
3. After Send kodiff stays open and marks the comments as sent.
4. Comments last as long as the page, for now; to reconsider.
5. "Copy as Markdown" stays beside Send.
6. A "viewed" mark for each file: yes.
7. Comments on the old side (deleted lines): yes.
8. The key list is the right direction.

## Not checked

The states were rendered in Chrome: thread and review (light,
1100), range (dark), stacked (760), files-open (440), edge. The
others were not looked at. The real libraries' annotation and
selection APIs were not read; the comment rules assume an
annotation under a line and a line-range selection, as their
description says.

## How a comment looks (the third try; the user: "still not happy how we render comments")

The user chose **Band** (2026-12-07). The mockup's Comments menu
keeps Note and Card for comparison only.

- **Band** (the user's choice): no card.
  The comment is a band directly under the last line of its
  range, with no gap: an 8% accent fill, and a 2 px accent bar at
  its left that continues the bar on the range's numbers. The text
  starts at the code's column, 12.5 px prose. At the band's right,
  10.5 px secondary: the place ("Lines 115–117"), Edit, Delete. In
  the split layout the band is under the side it is about (a
  comment on new lines: the right half), so it reads as part of
  that code; a file comment is the full width under the header.
  The composer has the same place and bar, with the accent border
  at its top and bottom.
- **Note**: the same, with the page's colour and a hairline above
  and below in place of the fill.
- **Card**: the first version, a bordered card with a header line.

### The band's bar is one line (the user: "doesn't look nice", a 1 px step)

The 2 px accent bar of the range's lines and the bar of the band
are at the same x and have the same width, so they are one line
from the range's first line to the band's end. Split: the left
edge of the comment's side (the pane's middle for the new side).
Stacked: the row's left edge. The band has no border of its own
at that edge.

## The list of keys (`?`) (the designer's review of the build's card, 2026-12-08)

State "6d". The build's first card had one column of 33 rows
beside a column with stretched gaps, and keys as accent text.

- **Card**: over the page, 16 px from the pane's top, centred;
  width `min(900px, 100% - 32px)`; height by its content, at most
  the pane less 32 px, then it scrolls inside. Background
  `--ko-bg`; border 1 px, the text colour at 18%; radius 12 px;
  shadow `0 12px 36px` black 28%; padding 14 px 18 px 16 px. The
  page behind is at 45%.
- **Head**: "Keys", 14 px at 600, 20 px line, 10 px under it; at
  its right a 20 px close x in the secondary tone. No button row.
- **Groups** flow in columns (CSS columns, 28 px gap, a group is
  never split): three from 860 px of card width, two from 560 px,
  else one. Gaps are fixed: 14 px under a group; nothing is
  stretched.
- The groups and their order: Move, Comment, In the composer,
  Review, View, In the filter, In the tree, Everywhere. The key
  for this list ("This list", `?`) is in View; there is no "Card"
  group.
- **Group name**: 11 px at 600, 18 px line, the secondary tone, 3
  px under it.
- **Row**: 22 px; a 112 px key column (the chips never wrap), then the text, 12 px prose,
  the text colour, one line, cut at its end.
- **Key**: a chip for each key of the row: the code font at 11 px,
  18 px high, at least 18 px wide, padding 0 5 px, radius 4 px,
  the text colour on its 8% fill, 4 px between chips. Not the
  accent: accent text reads as a link.
- **Texts** are short, with no article at the start: "Next row",
  "Old side, or fold a file", "Extend the range down", "Undo the
  delete", "Comments only, or all", "Send menu", "Open or close the tree",
  "This list", "Clear; back to the diff". The mockup's KEYS table
  has all of them. "Backspace, Delete" is the two chips "⌫" and
  "Delete".
- **Close**: `?`, Escape, the x, or a click outside the card. The
  focus goes back to where it was.

## A file header's order (the designer, 2026-12-08; the build's review, finding J4)

A fold or an unfold moves no control. The order, from the left:

1. The fold chevron, in a fixed slot.
2. The status letter, in a fixed slot.
3. The path. It is the only part that shrinks: it is cut at its
   START, and the file's name stays whole as long as it can.
4. `+n −n`, at its natural width, tabular digits.
5. Viewed.
6. The comment button; its count has room for two digits always,
   so a new comment does not move anything.
7. Only when the file is folded: the fold's text ("792 changed
   lines · Show", "deleted · 40 lines · Show"), in the secondary
   tone. It is the LAST part, so it comes and goes with nothing
   after it. When the header has no room for it whole, it is not
   shown; the chevron still unfolds.

Nothing is right-aligned, and the pane's top right 207 px stay
free of controls (the hover toolbar; these 207 px are Kido's and
do not scale).

**Sizes follow the terminal font** (the user; the form is the
build's, decided by the kodiff session). The code is at the
terminal's font size, and all chrome is proportional to it
through rounded tokens: one design px is the font size / 13, and
every size, line height, spacing, row height, radius and width is
`round(calc(var(--px) * N), 1px)`; a code line's height rounds up.
Never plain `em`: it gives rows of a fraction of a pixel. Where
these notes give px, they are at a 13 px font (19 px header, 22 px
tree row, 232 px tree, and so on).

## Fewer surfaces (the user approved it, 2026-12-08)

The user, of the build: "much better but I think we should
redesign by introducing less surfaces"; then: the tree is on the
page's background, with no panel fill, and the same idea goes for
the rest: separation by space, alignment and type, not by fills;
and: the current file in the tree is not bold, because a weight
change moves the text. The mockup's Surfaces menu compares
"Fewer" (the default) with "Before".

**What has a fill after this**: the added and deleted lines with
their word marks (the diff itself); the tint of a selected range;
the one filled button, Send; a floating menu or card. Nothing
else. **What has a line**: the accent bar of a comment and its
range, the accent lines of the cursor, the accent bar of the
current file. No hairline divides regions.

| Surface | Now | Why |
| --- | --- | --- |
| Tree panel | Merges with the page: no fill, no line at its right. The diff's number column and 8 px of space divide them. | The user. |
| Tree's top block (source, totals) | Stays as text. | It was text already. |
| Filter | Becomes text: "Filter files" and `/` in the faint tone, with no field. While it has the focus: the typed text and a 1 px accent line under it. | A field with a border is a surface for a control that is used seldom. |
| Current file in the tree | A 2 px accent bar in a fixed slot at the row's left edge and a fill of 12% accent in the page's colour (the user, 2026-12-12: as the current topic in koa; the bar alone made the tree's cursor read as the current file). No weight change. The tree's keyboard cursor keeps its two accent lines; a row that is both has both. Mockup state 6e. | The user: bold moves the text. |
| Tree's keyboard cursor | The same 1 px accent lines above and below the row as the diff's cursor. | One cursor look. |
| Comment count in the tree | The number in the accent colour, no pill. | A pill is a fill. |
| Tree's foot | No line above it. "Comments 4" and "Split Stacked" are text: on is the text colour (Comments also has a 1 px accent underline), off is the secondary tone. No weight change. | Buttons with borders were three more surfaces. |
| Send | Stays the one filled button. | It is the page's one action; it must be found at once. |
| File header | Merges with the page: no fill, no line. The header has one code row's height, with no gap between files; the name is at 600. While it sticks to the top it has the page's colour so the code does not show through it. | The band of the header was the most frequent surface. |
| Hunk line (`@@`) | Text in the secondary tone, no tint. | |
| "N unchanged lines · Show" | Text in the faint tone, at the code's column, no fill, no lines. | |
| The empty side in the split layout | The page; no hatch. No line between the two sides: the number columns divide them. | |
| Comment | The accent bar and the text in the prose font, with NO fill; the place, Edit and Delete at its right as before. Inside a run of added lines the page's colour of the comment's row already divides it. | This changes the fill of the band that the user approved; the bar, the place and the side stay. The Comments menu keeps the filled band for comparison. |
| Composer | The same: the accent bar, the caret, no fill, no border. Cancel and Comment are text; Comment is in the accent colour. | |
| Toast | Becomes text: one line in the tree's foot, above the controls ("Comment deleted · Undo", "Sent 4 comments to @kido-main"), for the same time. Narrow: in the top bar's free room. | A floating pill over the code was a surface for a few words. |
| Send menu, the Files menu (narrow), the keys card | Stay, as ONE kind of floating surface: the page's colour, a 1 px edge at 18%, 9 to 12 px radius, one shadow. A menu's marked row keeps the 8% fill. | A menu has to stand over the page. |
| Rename and binary notes | Text at the code's column, left aligned. | |
| Error pages | git's words as text in the error colour, with no box. | |
| Narrow top bar | No line under it. | |

Unchanged: the header's order (J4), the rounded tokens, the keys,
the comment's bar, place and side, Viewed.

The user's "Yes" came to a question with two parts (approve the
look; comments with no fill, or the band). The designer reads it
as: the look as the mockup shows it by default, so comments have
no fill. The Comments menu keeps the band until the user says so
in words.

Details for the build (the designer):

- **Narrow, the toast's text**: not in the top bar (it has no
  room beside the toolbar's reserve). It is one row directly under
  the bar, over the diff's first row, in the page's colour, from 8
  px at the left to the pane's right edge, cut at its end. It
  moves nothing, and goes after its time.
- **Inline code in a comment's text**: the code font, with no chip
  fill.

Not checked: narrow, the keys card, the error pages and the foot's
text line were not rendered with "Fewer".

## Wrap (the user approved it, 2026-12-09, with H, L, 0 and the one offset)

- **Wrap** is on at the start: a long line wraps at a word, as
  today. Off: one row for each line, and the code scrolls
  sideways.
- The control is the text "Wrap" in the tree's foot, after "Split
  Stacked": on is the text colour, off is the secondary tone, with
  no weight change. The key is `w`. Narrow: the key, and the same
  text in the Files menu's foot.
- The choice is for one run, as the layout's is.
- **One offset for the whole diff.** With Wrap off, every code
  line of every file has the same sideways offset. In the split
  layout the two sides move together. Reason: the reader compares
  the same columns of the old and the new line, and a move to
  another file or side does not jump.
- **What does not move sideways**: the line numbers, the `+` and
  `−` marks, the accent bars, the file headers, the hunk lines,
  "N unchanged lines", and the comments with their composer. A
  comment's text wraps at the width that shows.
- **To scroll**: the trackpad or Shift-wheel over the code; with
  the keyboard `H` and `L` move by 16 columns, and `0` goes back
  to the first column. The cursor's move to another row does not
  change the offset. No scroll bar is drawn at rest; the system's
  overlay bar shows while it moves, at the pane's bottom edge.
- A line that goes on past the right edge has no mark of its own.
- **On a toggle** the cursor's row stays at the same height on the
  screen, comments stay under their lines, and the offset goes
  back to 0.
- The keys card gets `w` "Wrap long lines" in View, and `H`, `L`,
  `0` in Move ("Scroll left", "Scroll right", "First column").

## The line between files (the user: "hard to see where one file ends and the next starts", 2026-12-10)

The user offered a bold bottom border. The rule (the designer's):

- Every file's header but the first has a line at its TOP edge:
  the end of the file before it. It is the one line that divides
  regions in the page.
- It is drawn inside the header's row (an inset shadow at the
  top), so the header stays one code row high and its text does
  not move.
- Thickness: 2 design px (`round(calc(var(--px) * 2), 1px)`).
  Colour: the text colour at 30% on the page's colour
  (`color-mix(in srgb, var(--ko-fg) 30%, var(--ko-bg))`), the same
  in light and dark.
- Width: the diff column's full width, from the tree's edge to the
  pane's right edge, also over the numbers' gutter. Not in the
  tree.
- A header that sticks keeps its line; it is then at the pane's
  top edge. A folded file has it too, so folded files in a row are
  rows with a line between them. The first file has none, and
  nothing is under the last file.
- "Unchanged lines below · Show" stays the last row of its file,
  above the line.

## The three lines (the user approved them, 2026-12-10; the user: also lines between the tree and the diff, and between the sides of a split diff; 2026-12-10)

This takes back "no hairline divides regions" of "Fewer surfaces"
for three lines only. They are one system: a neutral line of the
text colour mixed into the page's colour; fills still divide
nothing. No line adds width or height: each is an inset shadow of
an element that is there already, so nothing moves when a line
comes or goes. None of them moves with Wrap's sideways scroll.

| Line | Where | Thickness | Colour |
| --- | --- | --- | --- |
| File | The top edge of every file's header but the first ("The line between files"). | 2 design px | text 30% |
| Tree | The tree column's right edge, inside the column, for the pane's full height, also beside the tree's top block and foot. | 1 design px | text 18% |
| Split | The left edge of the new side's number column, on code rows only. | 1 design px | text 18% |

A design px is `round(calc(var(--px) * N), 1px)`, never under 1
px. The two upright lines are the lighter ones; the file line is
the one strong line, because a file is the unit of the review.

- **Tree line.** The file line stops at it; it is not broken by
  anything. Narrow layout: there is no tree column and no tree
  line. The Files menu is a floating surface with its own edge and
  shadow, and has no such line.
- **Split line.** Only code rows have it, so it is broken by every
  row that spans both sides: a file's header, a hunk line, "N
  unchanged lines", a file comment, the rename and binary notes.
  A file that is one column (only added, only deleted, or the
  stacked layout) has none.
- **Split line and comments.** A comment on the new side has its 2
  px accent bar at the same x: on the lines of its range and on
  its band the accent bar takes the line's place (the bar is drawn
  over it). The band's left half is the page, with no line. A
  comment on the old side has its bar at the old side's left edge;
  beside its range the split line goes on, and beside its band
  (which is the left half) the split line goes on at the band's
  right edge. The composer is as a comment.
- **Split line and the cursor.** The cursor's accent lines are
  drawn over it on the cursor's row.
- The file line crosses the split line's x: a header spans both
  sides, so the split line ends under a header and starts again at
  the next code row.

## The toast's line in the tree's foot (the user approved D, 2026-12-10)

The build keeps an empty line for the toast above the foot's
controls always (A), which leaves a gap under the tree's last row.
The designer's choice is D: no line is kept. While a toast shows,
its one line is drawn OVER the bottom of the tree's list, directly
above the controls, on the page's colour, for its time. Nothing
moves: the tree's rows keep their place (the last row that shows
is covered for 5 s), and the controls stay and can be used. The
distance from the list's end to the controls is then 14 design px
at all times.

## Hiding the tree (the user approved it, 2026-12-10; the user: a collapsible tree, a floating button to show it, also `t`, then the tree as a modal view)

States "8a" and "8b".

- **One state, two causes.** "The tree is hidden" is the page with
  no tree column. A pane under 560 px is always in it; a wider
  pane is in it when the user chose so. There is one such page and
  one floating tree, not two. This replaces the narrow layout's
  top bar and its Files menu: a narrow pane has no bar now.
- **To hide and to show the column**: `T`, or the arrow at the
  right end of the tree's first line (the source's line), in the
  secondary tone, with no box: "⇤" in the column, "⇥" in the
  floating tree ("keep it open as a column"). Under 560 px there
  is no arrow and `T` does nothing. The choice is for one run, as
  Split and Wrap.
- **The hidden page** is the diff alone, from the pane's left
  edge. The tree line is not there. Nothing of the column stays on
  the page but the button.
- **The button** floats at the pane's bottom left, 10 design px
  from each edge: 26 design px high, the floating surface (the
  page's colour, a 1 px edge at 18%, 8 px radius, a small shadow).
  In it: a small tree glyph, the count of files, and, in the
  accent colour, the count of comments that are not sent (absent
  at zero). A toast's text shows in the same button, after the
  counts, for its time, and the button is that much wider. The
  bottom left is the corner that is farthest from the pane's
  toolbar; it covers the numbers of the last row or two.
- **The floating tree** (`t`, or the button) is the WHOLE column,
  as it is when shown: the source and the totals, the filter, the
  files, and the foot with Comments, Wrap, Split | Stacked and
  Send. It stands 8 design px from the pane's left, top and
  bottom, 264 design px wide, on the floating surface. The page
  behind is not dimmed. The keys are the tree's.
- **It closes** on Escape, `t`, a click outside it, and on a
  choice of a file (Return or a click; the cursor is then on that
  file's header). Comments, Wrap and the layout change the page
  and leave it open; Send closes it. On a close without a choice
  the focus goes back to the diff's cursor.
- `S`, `r`, `w`, `s` and `/` work on the hidden page as before
  (`/` opens the floating tree with the filter in focus; `S` opens
  the floating tree and then the Send menu).
- **Nothing jumps**: when the column goes or comes, the cursor's
  row keeps its height on the screen, also when wrapped lines
  change their height with the new width.

## When the tree hides by itself (the user, 2026-12-10: the tree floats by itself in a narrow layout, with two thresholds, for split and for stacked; the user confirmed 1000 and 720)

This replaces "under 560 px" in "Hiding the tree" and in the
layout's notes. Widths are the pane's, in design px (they scale
with the font, as every size).

| Layout | The tree is a column from | Under it |
| --- | --- | --- |
| Split | 1000 | the tree is hidden (it floats on `t` or the button) |
| Stacked | 720 | the same |

- Reason for the numbers: with the 232 px column, a split diff
  keeps about 380 px for each side (some 48 columns of code), and
  a stacked diff about 490 px (some 60 columns).
- Split still turns to stacked by itself under 700, as before. So
  from wide to narrow: column and split; under 1000 no column,
  split with the pane's full width; under 700 stacked, no column.
  A user who chose Stacked keeps the column down to 720.
- A change of the layout (`s`) can so show or hide the column: the
  rule is applied again at once.
- Under the layout's threshold the column cannot be shown: there
  is no arrow in the floating tree and `T` does nothing. From the
  threshold up, the user's own choice (`T`) decides, and a hidden
  column stays hidden when the pane grows.
- When a resize or a layout change hides or shows the column, the
  cursor's row keeps its height on the screen. An open floating
  tree closes when the column comes back.

## The page on the shared library (the user accepted it, 2026-12-12)

kodiff's page takes the look of `webview/ui` where the two differ.
docs/design-kodiff.md has the built design; the list below has every
look decision. These change what the sections above say, and hold
over them:

- The Send menu, the floating tree, the tree button's surface and
  the keys card have the library's surface: an 8 px radius
  (`--r-popup`), a 1 px edge at 18% and a soft shadow in light; no
  shadow and an edge at 30% in dark. ("Hiding the tree" and "The
  list of keys" gave them radii 8 to 12 and one shadow in both
  themes. For some days the library's surface was square; Koa's
  popup decision gave it the radius, and kodiff got it with no
  change of its own.)
- A menu's rows are 22 high and inset: the popup has 4 px of
  padding round its rows, and the marked row is rounded. The menu
  is as wide as its content. It closes on a press outside it.
- A text control's focus mark is a 2 px accent underline, not an
  outline. The outline stays for the tree's and the diff's own
  controls.
- Edit and Delete on a comment have no underline.
- The gap between the layout words is 12.
- The main text action (Comment, Save) keeps its colour rule, now
  the library's `--action`: the accent in light, 70% accent with
  30% text in dark. The Send button's text is white (`--on-accent`)
  and its radius 6 (`--r-control`); a key chip's radius is 4
  (`--r-chip`).
- Not changed: the three neutral lines, the control height, the
  line heights of small text, the band with no tint and its bar on
  the gutter, the range tint, the added and deleted fills, the
  filter with no line at rest, the Comments word's underline when
  on, the tree's and the sent band's opacities, a comment's text
  as typed, the foot's words at 11.

`mockup.html` shows the look before this decision; the built page
and its snapshots (`kodiff/visual/__Snapshots__/`) are the
reference for it.

## The sync with Koa's decisions (the user decided the four questions, 2026-12-20)

plans/kodiff-design-sync.md compares kodiff with Koa's page. The
user chose from rendered alternatives; the designer ruled the rest.
These hold over the sections above where they differ ("Layout",
"A file header's order", "The three lines", "Hiding the tree").

`sync/states.html` (capture: `sync/states.png`) shows every state
below by its name, in light and dark (`sync/shots/NAME-light.png`,
`NAME-dark.png`). Each tile is the built kodiff page in WebKit with
the overrides of `sync/capture.ts`, not a drawing; the overrides
are the design in CSS, and the script's first lines give the
command. `mockup.html` is the hand-drawn proposal of 2026-12-07 and
shows none of this.

### The head (unit 3)

- **The tree column's head** is `--ko-header-height` (40 px) high at
  every font size. In it: the source, vertically centred, and the
  column arrow at the right. The totals line starts where the head
  ends, then the filter, then the list. States: `wide`, `stacked-scrolled`.
- **The source** is a title, so it is in the prose font: 600 at
  15/22 design px, Koa's title (`.ko-topics-line-name`). The same
  rule for "patch from stdin" and for the failure page's source.
  Paths, status letters and key marks stay in the code font.
- **The diff's head** is 40 px high, over the diff's whole width. It
  carries the whole header of the current file (fold, status, path,
  counts, Viewed, comment), vertically centred, each control in its
  slot. The current file is the last file whose header row has
  reached the head. So the first file has no header row under the
  head, and a later file's header row goes fully under the head
  before the head changes to it: the pane never shows one file's
  name two times, and the title changes in one frame, with no push.
  States: `wide`, `wide-scrolled`, `narrow`, `narrow-scrolled`,
  `hidden-scrolled`, `stacked-scrolled`.
- **The other files' headers** stay one code row, with the 2 px file
  line, and scroll with the diff. They are not stuck.
- **The shadow.** A head with content behind it has Koa's mark
  (`webview/ui/topics-list.css`, `.ko-topic-group::after`): a 1 px
  line at 18% and a 16 px gradient, four times as strong in dark.
  The diff's head has it when the diff is not at its top; the
  tree's has it under the filter when the list is not at its top,
  and it ends at the column's line. At rest a head has no line.
  States: `wide-scrolled`, `wide-tree-scrolled`.
- **The cursor on the current file's header** is drawn on the head:
  1 px accent lines at its top and bottom, in place of the shadow's
  line; the gradient stays. State: `wide-header-cursor`.
- **A folded current file** shows its fold text in the head, and the
  next file's header row is directly under the head. The fold text
  ends before the toolbar's room, and the path is cut to make that
  so. State: `wide-folded` (its tiles are captures of the built
  unit 3, because the override put the fold text in the toolbar's
  room).
- **The toolbar.** Only the head keeps room for the pane's toolbar;
  the one-row headers under it use the full width. The room stays
  one value, 207 px, in every pane: the page cannot know its pane's
  kind, and the loss in a float (104 px of the head's path, with a
  67 pt toolbar) is one row now. Under 560 design px the head keeps
  no room, as a header today. A variable from Kido.app for the
  toolbar's width is a possible later unit, not this one. States:
  `wide` (171 pt), `hidden-scrolled` (67 pt).
- **The floating tree** keeps its compact head (the source at 8 px
  from the surface's top, one row): it stands 8 px from the pane's
  top and has no strip to align with. Its list has the same shadow
  under the filter. States: `narrow-floating`, `hidden-floating`.
- **The failure page's** source line is the same head: 40 px, the
  title's font, 12 px from the left as the tree's title. State:
  `failure`.

### One chevron (unit 3)

Koa's glyph (`.ko-topic-chevron`): the character "‹" in the prose
font at 15/22 design px, 400, in the faint text colour (45%), turned
about its ink's centre (`transform-origin: .214em .817em`); the
text colour on hover and focus. It replaces every drawn chevron:

| Place | Open or shown | Folded or hidden |
| --- | --- | --- |
| A file's fold | turned -90° (points down) | turned 180° (points right) |
| A folder in the tree | the same | the same |
| The Send arrow | -90°, in `--on-accent` | - |
| The column arrow | 0° (points left: hide) | 180° (points right: show, in the floating tree) |

The tree's folders get it through the tree library's icon option or
its `unsafeCSS`; the slot's width does not change. "⇤" and "⇥" go.
The Send arrow is the library's `FilledButton`, which only kodiff
uses, so the change is in `webview/ui/filled-button.css`. States:
`wide-folded`, `hidden-floating`.

### The toast, the Send menu and a pending send (unit 2)

- **A long toast** shows three lines at most (the library's
  `.ko-notice-clamp` in place of `.ko-notice-line`), with the whole
  text as its `title`. It grows up: over the tree's list in the
  column, and in the tree button's surface, whose counts stay on
  its last line. The action (Retry, Copy, Undo) stays on the first
  line, at the right. A short toast looks as today. States:
  `toast-long`, `toast-long-narrow`.
- **An agent's state in the Send menu** is the library's dot at the
  row's end, not a word: green (`.ko-dot-running`, with its pulse)
  for working, the warning colour (`.ko-dot-waiting`) for an agent
  that waits for the user, no mark for idle. The word is the dot's
  accessible label and tooltip. kodiff's page imports
  `webview/ui/dot.css`; `.ko-dot-waiting` is in `topics-list.css`
  today and moves to `dot.css`, with no change of Koa's look.
  State: `menu-dots`.
- **A pending send** gets no new mark. The disabled button at 45%
  is the mark; a send ends in a few frames, and working dots would
  flash. The toast or the summary gives the result.

### The marks when keys go elsewhere (unit 4)

The accent says where keys go. Keys go to the diff when the document
has the focus and no composer, tree, filter, menu or keys card has
them.

- **The diff's cursor** (a line's two 1 px lines and its 2 px gutter
  bar, a header's and a gap's lines, a comment's lines) is in the
  accent only while keys go to the diff. Otherwise the same lines
  are in the secondary text colour (`--secondary`). Width, place
  and the line number's weight do not change, so nothing moves.
  States: `cursor-here`, `cursor-away`.
- **An open composer's** gutter bar and its line's cursor are in the
  accent while typing goes to the composer, and in `--secondary`
  when the document has no focus or a control outside the composer
  has it. The range tint and the Comment button do not change.
  States: `composer-here`, `composer-away`.
- A saved comment's bar stays in the accent: it marks the comment,
  not the keys.

### Not changed

The comment band keeps no tint and its bar on the gutter (the
user, again, 2026-12-20). Control-C is Escape (unit 1). kodiff
takes Cmd-O, Control-G and file links (unit 4), with Koa's rules
and no look of their own: a file header's path is a link only on
hover (the pointer and an underline), so the header at rest is as
above.
