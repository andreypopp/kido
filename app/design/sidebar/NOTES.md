# Sidebar reference — macOS 27

## Children in place, collapsed by default — approved 2026-11-07

Two changes the user asked for, previewed in the mockup ("Working
session + states" and "Claude Code · child records"; the **Split
Right** control above the window shows the layout rule). It is
implemented; docs/design-app.md ("Folded children") is the reference
for the code. The user answered every open question ("Decisions"
below). Change 1 went on 2026-11-13 with the child panes of subagents
(docs/design.md, "Decisions", 2026-11-13): a child in another window is an ordinary
window with a tab, and the slots, the breadcrumb and ⌘↑/⌘↓ are gone.
The mockup still draws change 1 and its breadcrumb; that part is
history, not the reference.

**1. A child shows in its parent's place.** The window layout holds
top-level panes only. A child window (a subagent, a run, a Claude Code
child) never has a layout of its own: it is one pane, and the app
shows it inside the slot of its top-level ancestor pane. Clicking a
child row (or Enter on it) swaps that slot to the child and focuses it;
the other slots of the window do not change. Clicking the parent row
swaps the slot back. A grandchild shows in the same top-level slot. The
tab strip is unchanged: the tab is the top-level window, and it stays
active while a child shows. Each slot remembers the pane it shows
(per top-level pane, in memory): switching tabs and back, or focusing
another slot, keeps the child in place. When the shown pane goes (the
run ends, the subagent's window closes), the slot returns to the
parent. When the parent goes, the slot goes with its subtree, as
today.

- **Layout edits act on the top-level window only.** Split Right/Down
  on a slot that shows a child adds the new pane beside that slot in
  the top-level window; the child stays in its slot. Zoom zooms the
  slot. Resize and float edits address the top-level pane. The app
  never sends a layout edit to a child window; nested layouts stop
  existing in the app. Close Pane (⌘W, the ×, the menu) closes the
  focused pane: with a child shown that is the child (and its window),
  through the same confirmation as today, and the slot returns to the
  parent.
- **A breadcrumb pill in the pane** (user, 2026-11-08, back after the
  2026-11-07 rejection). A slot that shows a descendant draws a pill at
  its top left, 8pt from the top and the left edges, in the COPY
  pill's family: 22pt high, 8pt radius, the pane background mixed 8%
  toward the foreground, the shared capsule edge and contact shadow of
  pane/NOTES.md "Capsule (shared)" (since 2026-11-09: edge 16% light /
  14% dark, shadow black 8% y1 blur 2 light / 30% y1 blur 3 dark, no
  inner highlight; the earlier lift shadow smeared on cream), 11pt
  text. It holds the path
  from the top-level pane to the shown one, `@kido-app › @sidebar-mockup`,
  names separated by `›`. Each ancestor is a button in the muted
  colour; clicking it shows that ancestor in the slot and focuses it.
  The shown pane's own name ends the path, in the label colour, not a
  button. A slot that shows its own top-level pane has no pill. The
  pill sits above the pane's content like the COPY pill and behaves
  like it: the toolbar and find do not hide it, and it moves down to
  y 48 together with COPY when the find capsule would leave less than
  72pt of clearance. In copy mode COPY keeps its place at (8, 8) and
  the breadcrumb sits to its right, 6pt after COPY's right edge, on
  the same line; they stay two capsules. Width: the pill takes what
  its text needs up to the slot width minus 16pt, minus COPY's width
  plus 6pt when COPY shows. Over that, it shortens in this order:
  middle ancestors (all but the first and the last) collapse into one
  "…" that is not a button; then each remaining ancestor name
  ellipsizes at its end, down to about 60pt each; last, the shown
  pane's name ellipsizes. While find or the hover toolbar shows on
  the pill's line, the cap also ends 6pt before them, and the pill
  shortens in the same order; it moves down to y 48 only when the
  room that leaves is under 72pt. When even the shortest form does not
  fit, with the shown pane's name down to about 40pt, the pill hides;
  it never clips inside its capsule, and ⌘↑ still works. The runtime
  pill at the slot's top right gives way: it hides when less than its width plus 6pt remains
  after the breadcrumb at its shortest, because the stripe and the
  sidebar suffix still name the runtime. The mockup does not show
  these collisions; this paragraph is the spec for them.
  The keys still move in the hierarchy: ⌘↑ shows the parent of the
  focused pane in its slot, ⌘↓ shows the child the slot last showed,
  or the first child when it never showed one; both do nothing at the
  end of the chain. Focus follows the shown pane.
- **Focus.** The focused row is the pane on screen in the focused slot,
  parent or child. No row marks a child that is on screen in an
  unfocused slot.
- **The server** (decided during the implementation, user,
  2026-11-07) keeps a child window to one pane for every client,
  removes a pane's whole subtree with it, and sizes each window that a
  client reports, so a child gets its slot's size. ko_tui keeps
  showing child windows as windows.

**2. Children are collapsed by default.** (The geometry of this
paragraph, the 30pt circles, the 40/54pt rows, the trailing chevron
and the hover fill, is the 2026-11-07 state; "Indicator on the right"
below replaced it on 2026-11-08.) A pane row with children
(child windows and Claude Code child records alike) shows them folded.
The hidden children appear as a line of the row (the third line in
this decision; the activity line since 2026-11-08, below): a row of 6pt status indicators, one for
each direct child that is not shown as a row, in the children's
order, 4pt apart, each in the
child's own colour (the same dot or green check as its row would show;
gray for idle). The circles start at the title's x, 30pt from the
row's edge, and the child rows come to them: the nesting step is 15pt,
so a child row's indicator (6pt in a 12pt slot, 12pt inset) also
starts at 30pt, and a folded and an expanded child line up under the
parent's text. The rest follow at 10pt centres. More
than six: the first six, then `+N` in 10pt muted tabular digits.
Exactly one hidden child: its name follows its circle on the same
line, in the activity text's 11pt muted style, cut with an ellipsis
before the trailing column, so the row keeps its height and the
common case (one subagent, one run) reads without expanding. The
line is a 12pt line box, so the row is 40pt (title + circles) or 54pt
(title + activity + circles); the title and activity keep their
places. The circles are the toggle: clicking them (or → on the
selected row) expands the children; the line goes, the row shrinks
back to 28/42pt, and a 10pt chevron-down appears in the trailing
column after the clock; clicking it (or ←) folds them again. Hover
brightens the circles and gives them the 10% labelColor fill at a 4pt
radius. Clicking the row's body still focuses the pane. Expanded state
is per pane, in memory, and goes with the pane.

- **Waiting expands only its child.** A collapsed parent whose
  descendant waits for input (a live agent, or a blocked Claude Code
  record) shows that descendant's row, and the rows on the path to
  it, under the circles line. The expanded child has no circle: the
  line lists only the children that are not shown as rows, so each
  child appears once, as a circle or as a row, and the circles plus
  the rows are the whole set. A parent whose every child is shown
  this way has no circles line and, until the user expands it, no
  chevron either. When the wait clears, the row folds
  back unless the user expanded the parent. A failure does not expand
  anything: its red circle shows it. Neither does a completion.
- **No tree guides.** The hierarchy guides go (user, 2026-11-07).
  Nesting alone shows the hierarchy: the 15pt step per level (so a
  child's indicator starts at its parent's title x), and the circles
  line under a folded parent. The multi-pane window bracket
  stays: the 1pt line 5pt inside a top-level window item that holds
  more than one pane, from the first pane row's top plus 10pt to the
  item's bottom minus 10pt, so it also spans the descendants shown
  under those panes. The nested-guide geometry below is historical.

### Indicator on the right — approved 2026-11-08

The row's status indicator moves from the leading slot to the
trailing column, after the clock (the mockup's **Indicator: Right**):
the same 6pt dot or check in the same 12pt slot, 1pt after the clock,
so 4pt of space separate the clock's text from the mark, the gap of
the folded-child circles (user, 2026-11-08).
The hover × replaces it there. The geometry (5pt padding, the leading
chevron slot, text at 23pt, the indicator centre 11pt from the right
edge) is below; it is implemented, and docs/design-app.md ("Sidebar",
"Folded children") is the reference for the
code.

The folded circles line is on the row's second line, the activity
line, not on a third line of its own: a row with folded children is
42pt like any two-line row. The circles take their width first, right
aligned; the activity text gets the rest and ends in an ellipsis
before them, with 6pt between. Without activity text the line holds
the circles alone. When the circles themselves do not fit between
the text column's start (23pt plus the indent) and the trailing
indicator, in a narrow sidebar or at deep nesting, the activity text
is already gone (it hides once its width falls under 16pt, so no
lone letter remains), and the line drops circles from the end into `+N`
until it fits, down to one circle and `+N`; a single child's name
ellipsizes instead. When one circle and `+N` still do not fit, the
line shows `+N` alone, the count without a circle; when even that
does not fit, the line is absent and the chevron alone says that
children exist. Nothing clips. The trailing column is the same on
every row: the elapsed clock, 1pt, then the 12pt indicator slot, so
the clock ends 4pt before the 6pt mark.

Each circle of a folded line summarises the hidden child's whole
subtree (user, 2026-11-08): the child itself, its descendant panes
and its OSC 7501 records, reduced by the order error > running >
idle. A folded circle has no "done": a clean end (the gray check:
done, or gone with outcome completed) counts as idle and is the gray
idle circle; a failed end (the gray cross) counts as error. So a
dead or idle child with a running grandchild shows a running circle,
and a child whose work all ended cleanly shows a gray one. The line
summarises the progress of the work, so the circles are ordered by
their reduced status, error first, then running, then idle, and only
then cut to the limit (six, or fewer on a narrow row) with `+N`;
within one status the children keep their sidebar order. The order
applies always, not only when the line overflows, so a running or
failed child never disappears into `+N` behind idle ones (user,
2026-11-08). The stress fixture's `@devpi` pane shows it: nine
children, the failed and the running one last in sidebar order,
first in the line. A waiting descendant needs no rule: it unfolds its
path. The rule is for the circles of the folded line only; an
unfolded row's mark and a top-level row's mark are their own status.

A running `async_bash(..., service: true)` job does not make its
ancestors look running (user, 2026-11-08): its OSC 7501 record is
`state=idle` with the msg "service: <name>", so its own row shows the
gray idle dot and the caption, and it reduces as idle in a folded
circle; its end still writes done or error. (The agent extension
wrote `working` then; the client cannot tell a service from a job
without parsing the msg, so the change is in the extension.)

An idle pane is a gray circle (the muted colour at 50%) everywhere:
in the folded circles line, where the line counts the children so
each one needs a mark, and in the row's own trailing indicator, top
level included (user, 2026-11-08; before that the row's idle
indicator drew nothing). So every row has a mark, and the header's
plus, centred 11pt from the edge, sits on the same column. The line
has no hover fill.

With the indicator on the right, the folded children line is right
aligned too: its last circle ends under the trailing indicator, and
for a single hidden agent child the name comes first, then its
circle (`@sidebar-mockup ●`); a single hidden job (a bash run, a
stream, a finished subagent with no live agent) is a circle alone
(user, 2026-11-09). The hit area is the circles and the name, as
before.

The collapse control is a disclosure chevron in the parent row's
leading slot, the 12pt slot that the status indicator left. Rows and
session headers have 5pt of horizontal padding (was 12pt), so the
chevron starts 5pt from the row edge, the title, the activity text
and the single-child name start at 23pt, the trailing indicator's
centre is 11pt from the right edge, and the folded circles end under
it. The header's plus is centred 11pt from the edge, on the
indicator column (user, 2026-11-08; it was 15pt). The nesting step stays 15pt. A row with children always
shows it, folded (right) or open (down): a 10pt chevron with a
1.75pt stroke (the one the title tabs use), muted at 70% with no
hover or pressed state, like the other
sidebar controls, but with the pointing-hand cursor, centred on the
title line. A
row without children has an empty slot. The chevron folds and unfolds
the block; the folded circles line still unfolds it too, and so do
Left/Right on the selected row.

A Claude Code record row with child records folds like a pane row
(2026-11-08, from the implementer's question): it has the chevron,
its own fold state keyed by the record id (in memory beside the
pane's, gone with the pane), and its own circles line on its activity
line for the hidden child records. The same rules apply: folded by
default, a waiting descendant forces its path open, failures stay
circles, only children not shown as rows appear as circles. The
record row itself stays display-only; its chevron and circles line
are its only controls.

The chevron shows the fold state, not what is visible. A folded
parent whose every child is shown for a wait, so that it has no
circles line, still shows the right-pointing chevron; a click sets
the state to expanded and turns it down, and nothing else changes.
The fixture "Claude Code · child records" shows this on the record
"Investigate sidebar layout".

Grouping is **Dividers + active fill** (decided, user, 2026-11-08;
renders `dividers-{light,dark}.png`). Between
two top-level windows of a session sits a 9pt divider row with a 1pt
line in the separator colour, inset 5pt from both edges, like the row
padding. No divider before the first window or after the last, and
none between nested windows. The fills are the standard system
fills, measured on macOS 27 (changed 2026-11-11, user: the stacked
fills were too dark). The focused pane row and the keyboard-selected
row get `systemFill`, labelColor at 10% in both appearances, 7pt
corners: the fill of a standard list selection, and the row fill that
shipped. A single-pane window gets nothing else: its row fill is the
window. A multi-pane visible window of the focused client is one
block in `quaternarySystemFill`, labelColor at 2.7% in both
appearances, 7pt corners, the block clips its rows, over all its
rows, including its expanded descendants, the records among them and
their circles lines; the focused row inside it is the flat 10% over
the sidebar colour, not 10% over the block, so a focused pane reads
the same in every window. (In AppKit: draw the block, then the row
fill as `systemFill` composited onto the sidebar colour, or clip the
row's rect out of the block.) Rows have no hover fill, so nothing
else stacks on the block. The separator is labelColor at 10% in both
appearances. The session header is outside every block: no divider
between it and the first window, and none after a session's last
window; the 10pt session gap separates sessions. The old
bracket and the other variants stay in the Grouping control for
comparison; nested hierarchy still has no guides.

Renders: `right-{light,dark}-*.png`.

### Grouping variants (exploration, not decided)

The **Grouping** control switches how the panes of one top-level
window read as a group, with the rest of the design unchanged. Renders
in `/tmp/kido-sidebar-children/group-{light,dark}-*.png`, on the
working session after one Split Right (a three-pane window).

- **Bracket** (the current design): the 1pt line 5pt inside the item.
- **Window row**: a 20pt header above the panes, the window's name in
  11pt semibold muted with "N panes" after it. Explicit, and a place
  for a rename and a close; costs 20pt per multi-pane window and a
  third row kind that single-pane windows do not get.
- **Card**: the item gets the 10% labelColor fill and a 0.5pt edge,
  with 2pt above and 4pt below. Reads at a glance with no extra
  height, but it is the same mark as the focused-row and the
  keyboard-selection fills, which then sit on it as a darker step.
- **Tight stack**: no ink; 8pt between window items, none between
  the panes of one window. Quietest, and it depends on noticing the
  gap; a two-line row next to one-line rows blurs it.
- **Layout miniature**: a 14×10pt glyph before the clock on each pane
  row of the window, N equal cells, the row's own cell filled (the
  preview knows pane count, not the real split). Says which pane is
  where, which nothing else does; costs trailing width and drawing
  code.
- **Position labels**: a 10pt muted word before the clock (left,
  middle, right). Cheapest "where"; labels each pane without drawing
  the group.
- **Shared status column**: the indicators of the window's panes move
  to the trailing column, with the bracket on the right edge. The
  group reads from the right; status leaves the leading edge the
  rest of the design uses.

### Decisions (user, 2026-11-07)

- Children show in the parent's slot; layout edits act on top-level
  panes; no nested layout.
- Children collapsed by default, a toggle on the parent row, the hidden
  children as circles, a waiting child expanded alone.
- Only a waiting child expands on its own. A failed child stays a red
  circle.
- Claude Code child records fold under the same circles.
- A breadcrumb pill in the pane when a slot shows a descendant
  (2026-11-08; rejected on 2026-11-07, brought back). ⌘↑ and ⌘↓ move
  up and down the hierarchy in the slot.
- No mark on a child that is on screen in an unfocused slot.
- Six circles, then `+N`, drawn in the row under the title, not in
  the trailing column (third line on 2026-11-07; on the activity
  line, right aligned, since 2026-11-08).
- A job row (an `async_bash` job, an OSC 7501 record `job/<id>` that
  koa's agent extension writes under its pi's pane) reads name first: the record's
  title is the job's name and its message is the command while it
  runs (`main-watch` over `scripts/main-watch.sh --stream`), and the
  end text when it ended (`lint` over `exit 1`). A running service
  reads the same, name over command, with no `service:` prefix; only
  its idle state (the gray dot) marks it as a service (user,
  2026-11-09; the fixture's `preview` row). Before 2026-11-09 the
  title was the command and the message the name; the user asked for
  the swap. The change is in the extension's writer and
  docs/design-koa.md "Status records and signals", not in the app: the app
  draws a record's title over its message as for every record. The
  "Claude Code + records" fixture shows both forms.
- A single hidden child shows its name with its circle, in the small
  muted font, on the same line (user, 2026-11-07), only when that
  child is an agent: a pane with a live agent or a program record. A
  single hidden job (bash run, stream monitor, or a subagent whose
  agent is gone) is a circle alone (user, 2026-11-09).
- No tree guides; nesting alone shows the hierarchy. The bracket that
  groups the panes of a multi-pane window stayed on 2026-11-07 and is
  gone since 2026-11-08 (dividers and the active window fill replace it).
- Condensed rows (user, "more condensed"): 13pt titles on an 18pt
  line with 5pt vertical padding, so 28pt one-line rows; the activity
  line is 11pt on 14pt, 23pt from the row's top, so 42pt; the circles
  line is 12pt, so 40pt and 54pt (since 2026-11-08 the circles share
  the activity line, so 28/42pt only). Session headers are 26pt with the
  label 5pt from the top, and the gap after a session is 10pt. These
  replace the 32/48pt rows, 29pt headers and 16pt session gap of the
  draft below.
- No gray circle (user, 2026-11-07; replaced on 2026-11-08: an idle
  pane is a gray circle again, in the circles line and in the row's
  own indicator alike): an idle indicator draws nothing, in the row's
  leading slot and in the circles line alike, but keeps its 6pt
  space, so nothing shifts: an idle row's title stays at 30pt, and an
  idle child in the circles line is a gap that still counts. The
  hover × still appears in the empty slot.
- Tighter leading slot (user, 2026-11-07; replaced on 2026-11-08 by
  the trailing indicator, the leading chevron slot and 5pt padding):
  the indicator slot is 12pt wide at the
  12pt inset, with a 6pt gap to the text, so the dot's centre is 18pt
  and the title, the activity text and the circles start at 30pt
  from the row's edge (was a 16pt slot, an 8pt gap and 36pt). The
  hover × fits the 12pt slot. The nesting step is 15pt again.

## Superseded draft (2026-11-07): uniform rows and hierarchy guides

History only. The guides were removed on 2026-11-08 ("Children in place" above: chevrons, no guides); the uniform rows stayed. The text below is the draft as it was. Native window chrome remains unchanged.

- All pane and child-record titles: 13pt system font, 18pt line height, regardless of depth or single-/multi-pane window; regular weight, semibold only on the focused and the keyboard-selected row (weight rule below).
- All rows: 32pt single-line / 48pt with caption, 7pt vertical padding. Captions: 11pt system font, 15pt line height, 1pt gap below title.
- Uniform 15pt nesting step for child windows and slash-separated program records, chosen so each nested guide sits exactly on the parent icon's center (12pt inset + 8pt half icon = 20pt; 15pt indent + 5pt guide inset = 20pt). No extra window/pane spacing or divider rows.
- All guides are identical vertical 1pt lines in one opaque color (`#bfbab1` light, `#4f555c` dark), with no horizontal arms, no transparency and no overlapping segments. A guide sits 5pt inside the left edge of the group it covers and spans that whole group, 10pt inset top and bottom: a multi-pane top-level window's guide covers its pane rows and every descendant between and below them; a nested guide covers a parent's entire children block, including grandchildren; a program-record guide covers all records under their parent. Single-pane windows have no window guide.
- Only the focused pane row gets a background highlight, with 7pt corners. No focused left-edge mark, window-wide fill, neighboring-pane fill or descendant fill. Guides are decorative, noninteractive, and do not affect hit targets.
- Program records are nested agent rows: the preview maps each record to an agent node (title or ID, caption as the activity line, state mapped onto the indicator kinds working→running, blocked→waiting, error→failed, done→done) and draws it through the one row builder, so heights, the 15pt step per slash component, the leading status indicator, the semibold title and the ellipsis all come from the same code as subagent and run rows. Differences: no @ prefix, no click or keyboard selection, and arrow navigation skips them. The @ means "an agent you can message", which is exactly a live local pi agent (Pi_agent). A native agent pane such as Claude Code (Some_agent) and an agent reached over SSH (a remote agent; message_agent only reaches pi sessions on the same server) cannot be messaged, so their rows and tabs stay semibold without the @. The preview gives both an `agent` of another kind: the Claude Code fixture (`native`) and the "pi-review on devbox" row in the work session (`remote`). Native code should do the same: one row view, records fed as agent rows with a display-only flag.

Guide geometry, measured in the preview (points from the window item's left edge; rows are 32pt or 48pt tall, titles at a 16pt baseline band):

| Guide | x (from its group's left edge) | Vertical extent |
| --- | --- | --- |
| Multi-pane window guide | 5 | first pane row top + 10 to window item bottom − 10 |
| Children-block guide | the parent row's status indicator center (20 from the parent row's edge) | parent indicator bottom + 3 to last descendant bottom − 10 |
| Program-record guide | the parent row's (pane or record) indicator center | parent indicator bottom + 3 to last nested record bottom − 10 |

Nested guides therefore grow directly out of the parent's status indicator, not from the first child's top. Multi-pane window guides have no parent icon and keep their own column.

Lines are 1pt with crisp edges, centered on their x. Guides draw above fills, as content does in native lists; the multi-pane guide therefore crosses the left edge of a focused row's fill. Keyboard-selection and focused fills both use 7pt corners.

Self-review (headless Chrome, light and dark, Claude Code and stress fixtures): every row measures 32pt or 48pt at 13pt title size across all depths; nesting steps are a uniform 15pt; indicators lead and clocks share one trailing column for rows and records. Fixed during review: record elbows previously started 28pt right of child-window stems and from the parent's bottom edge; the keyboard fill was square-cornered. Open visual point: whether the multi-pane window guide should stop at the focused row's fill instead of crossing it.

Leading icons are removed for now; the status indicator takes their place. Earlier icon variations, kept for reference (not in the preview any more):

| Set | Agents | Terminals | Runs | Notes |
| --- | --- | --- | --- | --- |
| A | `text.bubble` | `terminal` | as terminal | shipped before 0.17; removed |
| B | `sparkles` | `terminal` | as terminal | reads "AI" at a glance, lighter than a framed bubble |
| C | `text.bubble.fill` | `terminal.fill` | as terminal | heavier; solid shapes hold up better when dimmed and at 2× |
| D | `text.bubble` | `chevron.right` + underscore (`terminal` without frame) | as terminal | less boxy; the bare prompt is quieter next to the bubble |
| E | bot face (custom; no exact SF Symbol, closest `faceid` or a custom symbol) | bare prompt | as terminal | strongest agent/shell contrast, least Apple-native |
| F | `text.bubble` | `terminal` | `play.circle` | three kinds: async bash and stream monitors become runs, separating them from interactive shells |

Current rule: no leading icon of any kind. The status indicator (6pt dot; for done a plain green check with no circular base: the path `M0.2 3.2 2.1 5.1 5.8 1.1` in a 6pt box, stroked 2pt with round caps and joins in opaque green, which the app draws with NSBezierPath rather than an SF Symbol; its visual center sits on the dot's center, horizontally on the dot column and vertically on the title line's center, like every other indicator) sits in the former icon slot, centered 20pt from the row's edge (12pt inset + half the 16pt slot) plus 15pt per nesting level; idle is a gray dot (secondary color at 45%) so every row has a mark. The trailing column keeps only the elapsed clock. Program records use the same row layout, so a record's dot and title line up with child-window rows at its depth. Titles are regular; only the focused pane's row and the keyboard-selected row are semibold (600), whatever the pane runs (since 2026-11-09). The @ prefix and the dimmed "Terminal" title are the whole agent/shell distinction.

Review the default Claude Code fixture for program records and scroll to the multi-pane kido-app group for selectable nested windows. This is a draft for visual review, not an approved implementation specification.

---

## Earlier reference (historical geometry below)

Self-contained reference for Kido.app 0.10.1 on macOS 27. The implementation is authoritative: `App/{Sidebar,SidebarView,SidebarRow,WindowTabs}.swift` and `Packages/SidebarFeed/Sources/SidebarFeed/{Rows,Windows}.swift`. The HTML approximates native drawing; it does not replace AppKit.

```sh
open design/sidebar/mockup.html
```

## Evidence and appearance

Updated against `/tmp/kido-visual-macos27/index.html`: paired macOS 26/27 captures of `testSidebarCards.*`, `testFloatingSidebar.collapsed-floating`, `testHostLabel.*`, and `testWindowTabs.*`. Chrome now follows `/tmp/kido-chrome-macos27/{windowed-docked,windowed-collapsed,windowed-floating,fullscreen-docked}{,-crop}.png` and `frames.txt`: real active/key-window captures with measured AppKit frames at 2× backing scale. Fullscreen states also follow `/tmp/kido-fs-probe/kido-{light,dark}-{docked,wide,collapsed,floating,switched,reentered}.png`. Final corner verification uses `/tmp/kido-corners-macos27/{light,dark}-windowed-docked{,-crop}.png` and `{light,dark}-fullscreen-docked-crop.png`: these show the corrected square/edgeless docked sidebar. Their “could not reach Local” message is stopped-test-server content, not a design change. These supersede the initial fullscreen screenshot for toolbar/background geometry. All paths are local review artifacts, not runtime dependencies.

The old/new pairs primarily change native glyph shapes/rasterization, not the approved row geometry or palette. Keep system fonts at the existing point sizes rather than inventing larger sizes or heavier weights. Browser text uses the installed OS system font; CSS line boxes and SVG approximations cannot reproduce NSString/SF Symbol rasterization exactly.

The sidebar is a solid colour, not a material: the effective terminal background (Ghostty `background`) mixed toward black or white by the `window.sidebar_shade` percent of the YAML config file (`kido-sidebar-shade` of kido-app.conf before 68fc22e1) (−100…100; negative toward black, positive toward white, 0 = the terminal background). With no key or an empty value the default depends on the theme: −5% (toward black) when the terminal background is light, +5% (toward white) when it is dark, where light/dark is the app's existing decision from the terminal background's luminance (below 0.5 is dark). An explicit value applies as given on both themes. It follows live theme changes. The preview computes it the same way with `color-mix(in srgb, bg (100 − |shade|)%, black | white)` from the bundled themes kido-light `#fff9ec` and kido-dark `#171717` (app/Resources/themes); the defaults render as `#f2ede0` light and `#232323` dark. The **Shade** control previews the default and −100, −30, −10, −5, 0, +5, +10, +30 and +100. There is no separate visual-test surface any more: a solid colour renders the same under the snapshot tests as in the live window.

**Sidebar text appearance (approved, implemented).** The sidebar's light/dark appearance comes from the shade colour's own relative luminance, not from the terminal theme, so a large shade in the other direction (for example +100% on a dark theme) still reads. White text has the higher contrast ratio while the colour's relative luminance L is below 0.179 (the point where (L + 0.05) / 0.05 equals 1.05 / (L + 0.05)); above it, the light appearance (dark text) wins. In the app this is one `NSAppearance` choice for the sidebar subtree, computed from the same colour that fills it. The preview flips the sidebar's palette variables, not the terminal's.

The sidebar has no inset/shadow in docked mode. Default width is 292pt; Width previews also cover the measured 236pt and 320pt variants. Docked, the shade fills the full sidebar width/height with square corners and no hairline edge, in both windowed and fullscreen modes, up to the window top and behind the toolbar. The rounded outline visible in the supplied docked captures was a Kido bug and is intentionally not reproduced. Only the floating overlay keeps an 18pt rounded card with a 0.5pt labelColor-12% border. Floating mode overlays terminal content; in fullscreen its rounded card begins below the themed toolbar band.

Toolbar controls sit in window-level 52pt chrome. Coordinates below are CSS/AppKit points measured from the top-left, not 2× screenshot pixels. Traffic lights are 14pt, at x=19/42/65, y=19, with 9pt gaps. New Session is hidden in collapsed/floating modes. Toolbar symbols approximate the app's 20pt/small SF Symbol configuration.

| Control | x | y | width × height |
| --- | --- | --- | --- |
| New Session, docked | sidebar width − 86 | 8.5 | 32.5 × 34 |
| Toggle, docked/floating | sidebar width − 42 | 9.5 | 32.5 × 32 |
| Tab host, docked/floating | sidebar width + 8 | 8 | remaining width − 8, × 36 |
| Toggle, windowed collapsed | 142 | 9.5 | 32.5 × 32 |
| Tab host, windowed collapsed | 184 | 8 | remaining width − 8, × 36 |
| Toggle, fullscreen collapsed | 56 | 9.5 | 32.5 × 32 |
| Tab host, fullscreen collapsed | 98 | 8 | remaining width − 8, × 36 |

For 292pt docked: New Session x=206, Toggle x=250, tabs x=300. The header's first row begins at y=54 (52pt safe area + 2pt list inset); heading line box y=60.5; first pane row y=83. Table x=8, width=sidebar width−16. No decorative CSS border consumes layout space. Fullscreen hides traffic lights without inventing new docked/floating button positions.

The tab host is 36pt tall at y=8 within the 52pt toolbar. Tab surfaces stay 28pt tall (4pt inset in the host), 7pt radius, 2pt leading/1pt trailing inset, equal widths clamped to 85–220pt, with 11pt system labels. Active tabs use 7.5% labelColor fill and a 1pt stroke. No hover/press/focus-ring treatment. Fixed remote label: 11pt medium secondary text, 16pt line box centered in the host, 2pt leading inset, up to 166pt text width; total reservation is text width + 25pt, capped at 35% of the strip. Separator sits 11pt before that reservation's end. Offline/reconnecting dim label and separator to 45%; only the alias is a tooltip. Tabs scroll independently.

**Fullscreen background fix is represented, implementation settled.** The docked shade extends through the 52pt toolbar band, identical to the colour below. The themed band begins only to the right of the sidebar divider. Collapsed and floating fullscreen modes retain the themed band across the entire window; the floating card starts below that band. Width changes, session switches and fullscreen re-entry preserve this boundary. The docked shade has square edges and no outline. Only the floating card has rounded corners and a hairline border. This replaces the previous preview's incorrect cream band over docked glass.

## Closing, new windows and Connect to Remote Host — shipped

The close confirmation, the tab and row close buttons and the new-window controls shipped as below. The Connect to Remote Host sheet did not: the palette's Connect mode replaced it (../palette/NOTES.md); the sheet in the mockup is history.

- **Close confirmation.** Closing a pane or window asks unless every live pane in it, descendants included, is a quiet shell (the row titled "Terminal") that holds the foreground; any agent, also idle, a running command, a full-screen program, a shell of unknown phase (no integration, ssh) or another foreground process makes it ask, and a dead or lingering pane does not. The question is a standard window-modal alert sheet: app icon, bold 13pt title `Close “name”?`, 11pt message ("A program is still running in this pane. Closing the pane will end it." / "Programs are still running in this window. Closing the window will end them."), then stacked full-width buttons: **Close** (default, blue, Enter) above **Cancel** (Escape). Windows of quiet shells close without asking. The user settled that every path that ends a pane or window goes through this one confirmation: the × buttons, Cmd-W, menu commands, and any other app-issued kill. Closing the native macOS window is not one of them: it only closes that window's control client, the app and every pane keep running, and reopening redials, so it never confirms. Native: NSAlert as a sheet on the window, `.warning` style, Close as the default button, Cancel bound to Escape.
- **Tab status and close buttons.** The tab's status dot moves to the leading side: centered 15pt from the tab surface's leading edge. Hovering the indicator's own 16pt slot (not the rest of the tab) replaces the dot with a 16pt × close button centered on the same point; the dot returns when the pointer leaves the slot, and hovering elsewhere on the tab changes nothing. The label is always inset 26pt on both sides, so neither the dot nor the button changes the label's position or width on hover. Hovering the button only brightens it and adds a faint 4pt-radius fill. Click goes through the confirmation above. No press feedback beyond that. Cmd-W closes the focused pane through the same confirmation.
- **Close buttons on sidebar rows.** Hovering the status indicator's own 16pt slot on a pane row (never a program record, and not the rest of the row) replaces the indicator with the same × button in that slot; elsewhere on the row the indicator stays. Clicking closes that pane (its nested windows with it), via the same confirmation.
- **Tab titles in the sidebar's style.** Every tab title is regular weight (since 2026-11-09; before, a live agent's tab was semibold). A tab whose active pane is a live Pi_agent shows the display-only @ prefix (not doubled if already present); shell, run and other tabs have no @. Window names, identities and tmux data are unchanged.

- **Inline session rename.** Double-clicking a session heading's name edits it in place, Finder-style. The field replaces the label exactly in place: same 11pt semibold font and 18pt line, text starting at the label's x, primary text color on the sidebar background with a hairline edge and the accent focus ring, the whole name selected; the session + does not move and the body below does not shift. Enter or clicking elsewhere commits; Escape cancels. An empty or unchanged name reverts silently. A duplicate of another session's name keeps the field open and shows the reason under it in 10pt red ("A session named “x” already exists."), the heading growing to fit; editing again clears the error. A single click still does what it does today (nothing on the label). Native: an NSTextField swapped into the header cell on double-click, committed through rename-session, with tmux's refusal shown as the inline error rather than an alert. The preview changes only its own data.

- **Tab status marks by sidebar mode.** A tab carries one mark, combined from the panes of its window (since 2026-11-13; before, also from nested child windows) in the order error > waiting > running > done > quiet, where a done pane counts only while its outcome is unseen. The mark is the sidebar row's own indicator (6pt dot, or the green check) in the tab's 16pt leading slot, which the hover × still replaces; quiet shows nothing and the 26pt label inset never changes. Docked sidebar: red and orange only, as today, because the sidebar rows already show the rest. Collapsed or floating sidebar: running (green dot) and unseen done (green check) appear as well. Accessibility labels take the suffix of the shown mark only: " — error", " — waiting", " — running", " — done". Tabs cover only the current session; other sessions have no indicator. The "Tab status marks" panel under the window renders the same tab strip docked and collapsed/floating, light and dark, from the current fixture. The preview has no seen state for done rows, so every done row counts as unseen there.

- **New window button.** A 28pt-wide, icon-only + at the trailing end of the tab strip, outside the scrolling tabs, hover brightening only like the session plus. It opens a new shell window in the current session and focuses it.
- **Connect to Remote Host (redesigned).** A 440pt window-modal sheet: bold title, one-line lead ("Opens a new window attached to the host's kido server over SSH."), a **Host:** field (user@hostname or SSH alias, 11pt help line "Uses your SSH configuration, keys and known hosts."), then a bordered **Recent** list (132pt tall, 24pt rows, host plus a relative time, alternating row fill, blue selection). Clicking a recent host fills the field; double-clicking connects. Buttons: **Clear Recent** on the left (disabled when the list is empty, which shows "No recent hosts"), **Cancel** and the default **Connect** on the right; Enter connects, Escape cancels. Connecting records or refreshes the host in the recent list. The preview stores the list in browser localStorage and opens the sheet from the **Connect to Remote Host…** control above the window; natively it is the Spotlight/Shortcuts action's window or a menu command, and the recent list lives in app preferences. SSH's own checks still apply; the dialog never bypasses them.

## OSC 7501 child records — shipped

The default **Claude Code · child records** fixture shows program records below their owning pane, before selectable child windows: three working Claude Code subagents (one with a caption) and a nested blocked permission record. Like `lib/sidebar.ml` / `lib/ui.ml`: exclude the root id, order ids lexicographically by slash components (bytewise UTF-8), indent by component count even if intermediate records are absent, fall back to the full id for an empty title, show msg as the activity line. State mapping: working→running, blocked→waiting (orange), error→failed (red), done→done (green check), idle→gray. Visiting the parent pane (by row or tab) acknowledges done/error for that pane's serial; records stay, working/blocked stay visible, and a newer serial restores completion/error indicators. Everything else about a record's appearance is in the redesign draft above: it is an agent row.

## RPC 6.0 rules (approved)

The preview's fixtures follow the 6.0 feed shape:

- A pane item's `run` is an opaque run id or null, never a kind. The elapsed clock is attached when `run` is non-null and `started` is non-null, for any run.
- A pane item's `agent` is the live agent it reports, or null: `{kind: "pi", session}` for a local Pi_agent (its field is `session`, not `id`), `{kind: "native"}` for Some_agent (Claude Code), `{kind: "remote"}` for an agent over SSH.
- **Weight.** Since 2026-11-09, a sidebar row's title is semibold only when the row is the focused pane or the keyboard-selected row; agents, records, shells and runs are otherwise all regular. Weight marks selection, not kind: the status indicator, the @ and the dimmed "Terminal" title carry the agent/shell distinction. Tabs are all regular, the active tab included (2026-11-09); the tab's fill marks the active one.
- **The @.** Display-only, and only for a live Pi_agent. Native and remote agents are semibold without it; runs and records never get it.
- **Waiting is attention** only on a live agent or a record; a waiting indicator on a plain run is not an orange tab mark.
- **Notifications.** A run pane is silent only when it is nested under another item. A top-level run (no parent item) notifies like any pane.

The "Working session + states" fixture shows the regular-weight cases: the completed `pi-ui-perf`-style subagent under review-notes (gone, completed, `agent: null`) and the still-starting `perf-notes` subagent (a run with a clock, `agent: null`, idle dot).

## Approved (user, 2026-11-12): pane names at 14pt

The pane title (every pane, job and record row; not the session
header) is 14pt instead of 13, regular, semibold when the row is
focused or keyboard-selected, as before. Its line is 19pt (was 18),
so the two-line row is 43pt (was 42) and the status line (11pt,
unchanged) and the folded-child cluster start at y 24 (was 23).
Nothing else moves: the indicator stays centred on the title line,
the elapsed clock and the session header keep their sizes. The
mockup's "Title size" picker shows 13, 14 and 15; the user chose 14
as clearly larger than the 11pt status line without tall rows, and
long names still fit at 292pt, which 15 did not.

## Approved (user, 2026-11-12): back and forward

The user asked for back/forward buttons in the sidebar header,
because a pane is now reached by many jumps (a sidebar click, a
koa `@name` link, Cmd-Up/Down, the palette, a tab). The mockup's
header has them; a click on rows fills the history. The user
approved the mockups and left the shortcut to the designer:
Control-Command brackets, as below.

- **Placement.** After the traffic lights, where Safari and Finder
  put them, as one native 64pt toolbar item (two 32×28 buttons) in
  the toolbar's own flow, so every point of both buttons is
  clickable: the first item starts at 96pt in the unified title
  bar, so back is at 96 and forward at 128, and the items after
  it (New Session, the toggle, the tab strip) move right by the
  item's width. Collapsed: lights, back, forward, New Session's
  hidden slot (as before), then the toggle; the tab strip after
  it. `chevron.left` and `chevron.right` at the sidebar
  symbol size (`IconButton.sidebarSymbols`), the same hover
  brightening and no background. Fullscreen (no lights): the item
  is first, and the rest follows it in the same flow. Floating: as
  docked. The mockup's hand-placed numbers (80/112, 142/184,
  10/42) are the picture, not the spec; the native flow is.
  The docked sidebar's minimum width rises from 200pt to 256pt
  (one constant: the split's minimum, the initial clamp and the
  saved-width threshold), the least at which lights, history, New
  Session and the toggle fit without the toolbar's overflow menu
  (the toggle ends at about 246pt in the native flow, plus
  NSToolbar's margin); a narrower sidebar had no room for its rows
  anyway. Disabled at 35% opacity when the history has nothing
  that way; tooltips "Back ⌃⌘[" and "Forward ⌃⌘]".
- **One entry** is a focus target `(session, window, pane)` of one
  macOS window; each window has its own history. Only the shown
  pane counts: the target of a jump, not the top-level slot.
- **What pushes.** Every change of the window's focused pane that
  the user asked for: a sidebar row, a tab, Cmd-1…9, a `@name`
  link, the palette, Cmd-Up/Down, the directional pane moves
  (h/j/k/l, Cmd-Opt-arrows, Next/Previous Pane), a session switch,
  and a new pane or split (its new pane is the entry). Not: back
  and forward themselves, and a focus that the app moved on its
  own (the pane closed, the server reconnected, a window was
  killed). A repeat of the current entry pushes nothing.
- **Gone panes.** When a pane goes, its entries drop; the index
  stays on the current entry. So Back always lands on a live pane,
  and the buttons disable when nothing live remains that way.
- **Length.** 100 entries for each window; the oldest drops.
- **Shortcuts.** Cmd-[ and Cmd-] are Next/Previous Pane, Cmd-Shift
  the windows, Cmd-Option the sessions; so back/forward are
  Control-Command-[ and Control-Command-] (Xcode's Go Back/Forward
  are Control-Command-arrows). The mouse's back and forward buttons
  (buttons 4 and 5, `otherMouseDown` with buttonNumber 3 and 4)
  do the same when over the window. No swipe: the terminal scrolls.
- **Menu.** "Back" and "Forward" in the Shell menu's navigation
  group, after Next Pane and Previous Pane, with the shortcuts;
  disabled like the buttons. The palette lists them as commands.
- **ko_tui** gets nothing: its one view is the pane it shows.
- History is client state; no ko route.

## Proposal (user, 2026-11-11): two lines always, focus expands

The mockup's "Rows" picker (`rows=auto`, the default; `chevrons` is
the shipped design) shows two changes.

- **Every row is two lines** (42pt): the title, and under it the
  agent's status (its `tail`, what `set_status` set). A pane without
  a status, and every Terminal, app, ssh pane and job, has an empty
  second line (user, 2026-11-11: no cwd there, it is too noisy; an
  empty line is fine). An ended failure's second line is its cause
  ("exited with code 2", the signal, the start failure). A Claude
  Code record row shows its `msg`; a record without one shows its
  state word (working, needs your input, error, done, idle). The
  folded-children circles keep their place at the right of the
  second line; the text ellipsizes before them.
- **No chevrons.** A row's children show when the row is focused,
  or when the focused pane is one of its descendants (so a focused
  child keeps its path open); an unfocused row folds them into the
  circles. A waiting descendant still forces its path open. Record
  rows follow their pane: a focused Claude Code pane shows its
  records, an unfocused one folds them. Left and Right do nothing;
  Cmd-Up and Cmd-Down still step the hierarchy. With the chevron
  slot gone, the text starts at the row's 5pt padding.

## Approved sidebar geometry

Sessions are plain noninteractive 11pt semibold secondary labels in 26pt headers (29pt before the 2026-11-07 density pass), followed by windows; no session card or folding. Label line-box y=6.5pt. The trailing 11pt plus (matching the 11pt heading type) creates a new window (preview placeholder), with icon-only hover and center aligned to status circles, 11pt from the item's right edge (since 2026-11-08; 15pt before). Session bottom gap is 10pt (16pt before the density pass). The scrolling list has 8pt horizontal insets, 2pt top and 10pt bottom space.

Each window is one 7pt-rounded item containing its pane rows and their descendants. Active window gets continuous 10% labelColor fill, including all nested descendants. Focusing a child highlights its own subtree, not ancestors. Single-pane windows need no extra focus mark; multi-pane windows retain a 2pt leading mark with the row's vertical padding as its inset (85% white dark / 75% black light). Keyboard selection independently adds 10% fill and clears on mouse interaction.

Render children immediately after their owning pane, before the next sibling pane. Indent 16pt per level, no guides. Window bottom spacing is 3pt, with an additional 3pt after a pane's children, matching the native rows. Top-level windows alone have separators BETWEEN windows: the 9pt divider row with a 1pt line at 10% of the label colour, inset 5pt ("Grouping is Dividers + active fill" above). No nested dividers, no divider before the session's first window, none between panes of one window.

| Window kind | One-line height | Activity height | Top padding | Activity y |
| --- | --- | --- | --- | --- |
| Top-level single | 32pt | 44pt | 7pt | 25.5pt |
| Top-level multi | 30pt | 42pt | 6pt | 24.5pt |
| Nested single | 28pt | 40pt | 5pt | 22.5pt |
| Nested multi | 26pt | 38pt | 4pt | 21.5pt |

Superseded by the redesign draft above for titles, insets and the leading slot. Still true: activity is 11pt on a 15pt line box, aligned with the title at x=36pt plus nesting; trailing inset 12pt; clocks are 10pt tabular digits on the first line.

No leading icons (superseded; see the redesign draft above). Agent display names get `@` without doubling it; feed identities and tmux tab names are unchanged. Quiet shell panes show dimmed **Terminal**, retaining completion/failure statuses: match native Rows.swift exactly (kind shell, no run, indicator idle/done/failed). Unintegrated/unknown and running shells retain their original titles.

Statuses: idle gray dot; running/compacting green dot; done and gone/completed the same plain green check; waiting for input orange dot; failure red dot. The feed's attention flag also includes completion and must not itself select orange. Dots are 6pt; the check is the same 2pt-stroked path in HTML and in the app, so the two render identically.

## Interaction and fixtures

Arrow keys/j/k navigate, Enter focuses a pane, Escape returns focus to the pane. Session/window creation and terminal content are placeholders. Captured timestamps are historical, not a live feed connection. Fixtures include nested multi-pane windows, long titles, waiting/failure/completion, SSH/shells, and orphaned windows. Preview selectors cover Light/Dark, docked/collapsed/floating, fullscreen, widths 236/292/320pt, sidebar shade, local/remote/long host and connection state.

Tabs restore each window's remembered active pane. Names/existence/order come from simulated tmux inventory; hierarchy and error/request status come from the last snapshot. Descendants select their nearest surviving ancestor's tab; orphan windows get their own. Error wins over input requests; completion/running/idle add no tab dot. Cmd-1…9 follows tab order, clamping out-of-range numbers to the final tab.

Remote entry remains Spotlight/Shortcuts **Connect to Remote Host in Kido**, with Host input and a separate window per request. No in-app picker or Recent Connections. Titles are Session locally, user@host / Session remotely; the native title is hidden, with the host identity displayed beside tabs.

## Final capture review

Re-reviewed native light/dark corner-fixed crops and the earlier populated chrome/fullscreen references against a rendered Chrome preview, including a temporary matching single-window `main`/`zsh` fixture at 900×560. Corrected remaining small differences: traffic lights had flat colors instead of the native shaded treatment; pane SVGs had excess internal whitespace; tab strokes sat entirely outside rather than centered on the path; title truncation differed by 1pt without a clock and 2pt with one; the last window's 3pt gap could collapse into the session's 16pt gap (the body now establishes a flow root).

Browser-measured coordinates match frames.txt: traffic lights (19/42/65,19), New Session (206,8.5,32.5,34), Toggle (250,9.5,32.5,32), tab host (300,8,…,36), first heading (8,54,276,29), first pane (8,83,276,32). Windowed collapsed Toggle/tabs x=142/184; fullscreen collapsed x=56/98. Docked has no border pseudo-element; floating retains its 18pt outline below the 52pt band in fullscreen. CSS 0.5pt borders are one physical pixel at native 2× backing scale; a 1× browser can round them to a full CSS pixel. Exact native rasterization/material equivalence is not claimed.

## Limitations

- Font metrics, SF Symbols and color management cannot be exactly reproduced by HTML; compare against the real app for final visual decisions.
- `started` is nullable; retained completion runtime requires an end timestamp/duration.
- `tail` is generic display text, not a distinct set_status field.
- No pi/Claude provider field or separate monitor kind; `run` is an opaque id, so bash runs and stream monitors look alike.
- Independent subtree folding is not implemented; sessions are plain labels.

## Closable records (2026-11-14, spec)

A record with `closeable: true` (koa's in-process subagents) shows
the pane row's close button: the same ×, the same 16pt slot, only
while hovering that slot, in place of the record's status indicator,
the clock unchanged. No confirmation: the app sends `close` with the
record id and the program decides. Until the program removes the
record, the row's title and status dim to 50% and the × is gone (the
indicator shows again, dimmed); a second click does nothing; after
5 s without removal the row returns to full and the × works again.
Keyboard, sidebar focus mode: the pane row's close key on a selected
closable record; nothing on another record. Context menu: "Close",
with "Show" above it on a selectable record; no menu otherwise. No
tooltip; the accessibility action is "Close".

## Job rows: the click, in koa's own terminal (2026-11-14, primary)

The user: "why a float? turn the current view into a terminal." A
click on a job record: koa saves the page's state (draft and
attachments, scroll, folds, the view), `ko webview leave`, and runs
`less -R +F <log>` on its own PTY with a prompt line "Job · <name> ·
q back to koa  F follow  / search". Back: q, or a click on koa's pane
row or the job row again (koa ends the viewer and `enter`s); the page
returns as it was, the draft and attachments in the composer, the
same view, the terminal time counted as not focused for the divider
and the Latest count. Sidebar meanwhile: the job record `selected`,
koa's pane row active with the activity "log · <name>". The job
ending shows in the sidebar's status; the terminal keeps following
until q. × stops the job, the viewer stays. Browser mode offers no
selection on job records; the transcript's job card is the answer
there. The float version below stays as the alternative.

## Job rows: the click, the float alternative (2026-11-14)

A click on an async_bash job record opens a float terminal pane with
the editor float's machinery (a child pane of koa's, fixed title "Job
· <name>", no close confirmation, centred over koa's pane at 80%,
role `ko.role: job-log`) running `less -R +F <log>`: real rendering,
colours, scrollback and search; q closes it. The record stays
`offered` while its viewer is open (`selected` means what koa's pane
shows; several job floats can be open); a second click raises the
viewer; one per job. The float's title is fixed; the job's outcome
shows in the sidebar row's status; the float stays until closed. No
record marker (user): the context menu is the generic "Show" and
"Close"; Close stops a running job and clears an ended row.
Closing the viewer leaves the job running. The row's × (and the
close key) stops the job, services too, dimming the row as for a
closable record; on an ended row it clears the row. Finished rows
linger 60 s, not 5, so they stay clickable. Context menu: the
generic "Show" and "Close". ko_tui and the browser page need nothing.

## Two text sizes, configurable (2026-11-28, spec; PR #23 ba4508de0 reshaped)

The user: the sidebar has two text sizes, both settings, and
everything else derives from them. Today's four (14, 13, 11, 10)
become title and detail.

- **The two sizes.** `title` (default 14): pane titles (regular, or
  semibold on the focused or keyboard-selected row), the runtime
  footer's row names (13 before). `detail` (default 11): session
  headers and the rename field (semibold), a pane's second line, a
  lone folded child's name, the footer header (semibold) and its
  aggregate (monospaced digits), the runtime suffix after a title
  (13 before: it is a caption, in the muted colour, on the title's
  baseline), the elapsed clock (monospaced digits; 10 before), the cluster's
  "+N" overflow (the clock's font; 10 before), the rename error (10
  before) and the runtime footer row's kind, state and failure text
  (13 before, the same font as the name; it is a caption of the
  name). The clock at 11 measures its own width, so the title ellipsizes
  about 2 pt earlier; the 4 pt gap to the trailing marks and the
  marks are unchanged, nothing crowds. Every detail text on the
  title line (the runtime suffix, the clock) sits on the title's
  baseline (`top + titleAscender − detailAscender`), not at a fixed
  offset from the row's top (the unit, 2026-11-28: at 18/13 a
  top-aligned clock floated 1.5 pt above the title's baseline; at
  14/11 the clock moves down about 0.8 pt, accepted).
- **Icons.** The toolbar buttons stay fixed (20, small). Row and
  footer glyphs are offsets from `detail`, rounded: the row's close
  × `detail − 3` (8), the row's + and the footer chevron `detail`
  (11), the footer start/stop `detail − 1` (10), the footer error
  triangle `detail + 1` (12). Status circles stay 6 pt with 4 pt
  gaps, and the folded-child cluster with them: they are marks, not
  text.
- **Metrics from the two sizes** (one `SidebarMetrics` value, the
  inputs `title`, `detail` and the density; the rules reproduce
  main's numbers at 14/11, corrected 2026-11-28 against
  `Rows.swift`: today's numbers are the defaults). Title line =
  `round(title × 1.36)` (19 at 14, 27 at 20; ceil would give 20 at
  14). Every pane and program row has
  the two-line box, `titleLine + 2 × detail + 2` (43), whether or
  not its second line has text; the status mark centred on the title line (its centre at `5 +
  titleLine / 2`, 14.5), and the folded-children cluster's origin
  at `y = titleLine + 5` (24; its circles centred at 30). Session header = `2 × detail + 4` (26).
  Nesting indent = `title + 1` (15), after the 5 pt leading. Fixed:
  the top-level divider row 9, the session gap 10, the horizontal
  row and header padding 5, the row's plus button centred 11 from
  the right edge. Density `compact` removes 3 pt above and 3 below
  the text of a pane row and a header: rows 37, headers 20, the mark's centre at `2 + titleLine / 2` and the cluster at `y =
  titleLine + 2` (21); nothing else changes. Every other
  length that today holds a number follows the same two rules, so
  it is today's number at 14/11: the cluster line of folded children
  and the line that names a lone folded child are the row's second
  line (`detail`); the runtime footer's header is `2 × detail + 7` (29, plus its 1 px
  separator; the unit, 2026-11-28: today's number, not the
  session-header rule) and its rows `titleLine + 9` (28), with
  the row's insets and the hit rects of its start/stop and chevron
  derived from the detail glyph size (the glyph plus 6 pt on each
  side, at least 22 pt square); density changes the footer not at
  all; the drag insertion marker stays 2 pt; the divider line stays
  1 pt (2 px at 2×), as today. Hairlines
  and separators stay 1 backing pixel at every size and density.
- **Settings.** One group, nested:
  `app.sidebar.font_size` (title), `app.sidebar.detail_font_size`,
  `app.sidebar.density` (`regular` | `compact`), `app.sidebar.shade`
  (moved from `app.window.sidebar_shade`; no alias: the old key is
  the plain unknown-field error, as any removed key). Ranges: `font_size` 10–20,
  `detail_font_size` 8–16; `detail_font_size` is clamped to
  `font_size` (a detail larger than the title is a mistake, not a
  choice). The sidebar's minimum width = `max(256, round(title × 18.3))`,
  at most 400 (256 up to 14, 366 at 20; the unit, 2026-11-28: 256
  is the narrowest width at which the toolbar's buttons fit without
  an overflow menu, docs/design-app.md "Sidebar", and the toolbar
  does not scale); the maximum width becomes
  `max(360, minimum)`, so a large title size widens the clamp
  rather than stopping the minimum; the default width is unchanged.
- **At the defaults (14/11) versus main:** the footer's runtime
  names 13→14, the runtime suffix 13→11, the clock and the rename
  error 10→11, the cluster's "+N" 10→11, the footer row's kind,
  state and failure text 13→11; every glyph size, row height (43), header (26),
  divider (9), gap (10), inset and indent (15) is the same number
  as today. Nothing else changes.

## One session at a time: the session title and the pane list (2026-12-04, handed to implementation)

Mockups: `one-session.html` is the reference for the list (every
decision below, interactive; tick "Alignment guides") and
`titlebar.html` for the title bar (sidebar open and closed, the
menu). `structure.html`, `picker.html`, `list.html`, `windows.html`
and `details.html` are the options the user chose from, kept for
the record; `mockup.html` is still the design that ships until
this one lands. "The user" marks a decision
the user made; the rest are the designer's values, which the user
saw in the mockup and passed on without changing.

**The title bar**

- The user: the sidebar shows one session at a time. The session
  is picked from a pop-up that is the session's name as a title
  (15 pt bold, an up/down chevron after it) in the title bar,
  directly after the traffic lights, at the same x with the sidebar
  open or closed.
- The user: the New Session button goes away; New Session is an
  item of the title's menu (⌘N unchanged). The Back/Forward toolbar
  buttons are removed for now; the history, its shortcuts and the
  mouse buttons are not part of that decision. A session has no
  activity indicator: none on the title, none in the menu.
- Replaced on 2026-12-05 by the app's own session menu panel
  ("The session menu with remote hosts"); New Session is the +
  on the group's header.
- **No tabs with the docked sidebar open** (the user, 2026-12-05).
  While the docked sidebar is open, the tab strip is not shown:
  the list has every window with its number. The title bar right
  of the sidebar is then the empty themed band, and drags the
  window. With the sidebar closed, and with the floating sidebar
  over the terminal, the tabs show as today, with their own +.
  The change has no animation of its own; it happens with the
  sidebar's.
  - New Window: a + (`plus`, the toggle's size and style, hover
    brightening only) stands directly left of the sidebar toggle,
    6 pt before it, only while the docked sidebar is open. A click
    is New Window; Option-click is New Agent, as on the tabs' +.
    The title's limit then ends 8 pt before this +.
  - Close Window has no control in this state: the menu and its
    shortcut. Reordering windows is the list's drag, as built.
    ⌘1–9 do not change.
- **No band over the panes with the docked sidebar open** (the
  user, 2026-12-06: "we shouldn't render tabbar strip at all while
  sidebar is open, outside of sidebar"; the rule below approved).
  - With the docked sidebar open, the pane area starts at the
    window's top edge, right of the sidebar. Nothing is drawn
    there: no band, no line. The sidebar's divider runs to the
    window's top.
  - The traffic lights, the session title, the + and the sidebar
    toggle stay in the sidebar's own 44 pt top band, at their
    places.
  - Sidebar closed, or floating over the terminal: the band is
    back across the window with the title, the toggle, the tabs
    and their +, and the pane area starts below it, as before.
  - Fullscreen: the same rule.
  - No extra top padding: a pane keeps its own inner padding. The
    window's rounded top-right corner clips the pane.
  - Accepted by the user: the top panes get 44 pt more height when
    the sidebar opens and lose it when it closes, so their
    programs get a resize on each toggle. This replaces the fixed
    44 pt top margin of both sidebar states.
  - Accepted by the user: the window drags only by the sidebar's
    top band. A drag that starts on the session title moves the
    window; a click there still opens the menu. The area over the
    panes belongs to the panes: clicks and drags there go to the
    terminal, and AppKit's title-bar handling must not take them.
- **A long name** (the user, 2026-12-05: today the title is
  hidden when it does not fit; it must end in an ellipsis). The
  title item is never hidden and never goes to the toolbar's
  overflow. It is as wide as the name. With the sidebar open, its
  limit is the room that is there: it ends 8 pt before the sidebar
  toggle, so it grows and shrinks with the sidebar's width. With
  the sidebar closed, its limit is 200 pt (the user confirmed the
  value), text and chevron together: about 22 lowercase characters
  of a local title, about 25 of a remote one. Past the limit the name ends in an
  ellipsis; the chevron stays, after the ellipsis. A remote
  title's two lines have the same limit, and each ends in its own
  ellipsis. The tooltip has the full name, as built. The title's
  x does not change. The sidebar toggle is at the sidebar's right edge
  when the sidebar is open and directly after the title when it is
  closed; the tabs follow.

**The list**

- The user: no window rows and no window names; the list is panes
  only, every pane of every window of the shown session, always. A
  window is a block of pane rows; its number (the ⌘1–9 index;
  later windows keep a number without a shortcut) stands in the
  number column of its first pane, and its other panes leave the
  column empty. No accordion, no dot cluster, no session header
  rows, no dividers.
- The user: a leading icon for the pane's kind: a terminal (SF
  Symbol `terminal`) for shells, ssh and jobs, a speech bubble
  (`bubble.left`) for agents. Secondary colour; the label colour on
  the focused row. This reverses "status leads the row, no kind
  icons": the status dot is at the right again. An agent keeps its
  display-only @.
- A click on a pane row focuses the pane and goes to its window.
  The focused pane's row has the selection fill and the semibold
  title; the active window's number is in the label colour, the
  others in the tertiary colour.
- A pane has a second line only when it has text for it (an
  agent's status, a failure cause); otherwise the row is one line.
  This replaces "every row reserves two lines".
- **The grid** (checked at 3×): one 20 pt margin on both sides and
  6 pt between columns. The window number (the detail size,
  semibold, tabular) at x=20–27, under the first traffic light's
  left edge; the icon, 14 pt, at x=33–47; every text (the title,
  the second line) from x=53; the status dot's right edge 20 pt
  from the right edge, under the right edge of the sidebar
  toggle's glyph. The number, the icon, the clock and the dot
  are centred on one line, the middle of the title's capitals
  ("The row's centre line" below). The clock ends 4 pt before the dot and the title keeps
  8 pt before the clock. A row is 28 pt (4 + a 20 pt title line +
  4), or 42 pt with a second line (14 pt); the selection fill is
  inset 10 pt from both edges, with 10 pt of padding inside on
  both sides, radius 6. Panes of one window touch; windows are
  8 pt apart; the list starts 6 pt under the 44 pt title bar.
  These are the numbers at the default text sizes (14/11); "Two
  text sizes" still names the two sizes, and its row-height rules
  need the one-line row added.

**Nested rows, New Window, the active window** (the user approved
the recommended option of each, 2026-12-05; `details.html`)

- **Nested rows are program records only** (koa's subagents and
  jobs, Claude Code records), as shipped. A pane's `parent` is a
  lifetime edge: a child pane is a row of its own window, like
  any pane. A record is a row on the same grid, one icon column
  (22 pt) further in per level (icon at x=55–69, text from 75,
  and so on), with no window number. Its second line, clock and
  status dot are as on any row, and the dot stays in the one
  right column. A pane's records belong to the pane's window
  block: no gap before or between them. A record is clickable as
  shipped (docs/design-app.md, the record with a `selection` on a
  pane whose inbox is open: koa's subagents and jobs): a click or
  Return selects its pane and shows the record in it, and the
  record's row then has the focus fill and the semibold title
  in place of the pane row's. Every other record (Claude Code's)
  is display-only: no click, no selection, skipped by the arrows.
  A record without a `msg` keeps its state word on the second
  line, as shipped. Floating panes have no rows, as shipped:
  "every pane" means every tiled pane.
- **Folding: a click-to-open chevron** (the user, 2026-12-05,
  knowing that main ships the focus rule of 2026-11-11; this
  replaces it: focus no longer opens or folds anything). A pane
  or a record with child records has an 8 pt chevron 5 pt after
  its title, in the secondary colour, pointing right when folded
  and down when open, with no hover or selection styling and a
  pointing-hand cursor. Each has its own explicit fold state,
  keyed by pane or record ID, folded by default, kept by the
  window while the app runs. A click on the chevron or on the
  cluster toggles it; on a keyboard-selected pane row, Right
  opens and Left folds. A waiting record forces its path open and
  leaves the cluster without changing the fold state, so the
  chevron still shows the explicit state.
  The marked record (the one whose view the focused pane shows)
  forces its path open in the same way, so the focus mark is
  never hidden. Left and Right work on every keyboard-selected
  row that has a chevron, a record row included.
- **The cluster** stands for the hidden children: each hidden
  child's subtree reduced to error > running > idle, sorted by
  that, six then +N, never clipped (+N alone, then nothing). It
  is on the title line, 6 pt after the chevron: 6 pt dots 4 pt
  apart, centred as the status dot. The title truncates before
  the chevron; the cluster keeps 8 pt before the clock. No
  cluster line, and a lone hidden child is not named.
  The user kept this place (2026-12-05) over the right of line two
  and a count, after first disliking a misaligned drawing: the
  chevron, the cluster's dots and the status dot share one centre.
- **New Window:** the list has no control for it. The tab
  strip's plus, the menu and the shortcut stay; while the docked
  sidebar is open, the + is beside the sidebar toggle ("No tabs
  with the docked sidebar open").
- **The active window:** when the active window has more than one
  displayed row (a split, or shown children), a block in
  quaternarySystemFill behind all its rows, inset 10 pt from both
  edges, radius 6: the selection fill's frame, so the focused
  row's fill sits on it with the same edges. A one-row active
  window has no block. The number stays in the label colour.

**The grid in the two text sizes** (the designer's rules,
2026-12-05; they give the numbers above at 14/11, but for the
mockup's 20 pt title line: `titleLine` = round(title × 1.36) = 19
stays, and the mockup's extra point is the bottom padding)

- Row: 5 + titleLine + 4 = 28. With a second line: 5 + titleLine
  + (detail + 3) + 4 = 42; the second line's box is directly under
  the title line. Compact takes 3 pt from the top and 3 pt from
  the bottom: 2 + titleLine + 1 = 22, and 36. (Corrected
  2026-12-05: the first build had 4 above and 5 below, which put
  the title 1.4 pt above a one-line row's middle.)
- Fixed at every size and density: the 20 pt side margins, the
  6 pt column gaps, the selection fill's 10 pt inset and radius 6,
  the 8 pt between windows, the 6 pt above the list, the 6 pt
  dots and their 4 pt gaps, the 8 pt chevron and its 5 pt and
  6 pt gaps.
- Number column (the user, 2026-12-05: "more compact and
  consistent with the right side", replacing detail + 5 = 16):
  one digit wide, the width of "0" in the number's font rounded
  to the nearest point (7.28 → 7 at 11; not ceil, which gives 8),
  from x=20. The number is in the detail size,
  semibold, tabular, right-aligned to the column's right edge
  (x=27), so a one-digit number starts on the 20 pt margin as the
  dot ends on it, and a number of two digits grows left into the
  margin (to about x=14, inside the selection fill). Icon: a
  column of title (14) wide. Text starts at
  20 + 7 + 6 + title + 6 = 53.
- Nesting step: title + 8 (22): the icon and its gap, plus 2 pt,
  so a child's icon starts 2 pt right of its parent's text.
- **The row's centre line** (corrected 2026-12-05, after the user
  saw the first build: the icon was 1.9 pt under the middle of
  the capitals and stretched to a square, the number 1 pt under
  the icon; checked in a 4× AppKit render of the old and the new
  rule). The title is drawn from the top of its box, so its
  baseline is at box top + ascender. The user (2026-12-05):
  centred visually. So the centre line is the middle of the
  one-line row, c = (top padding + titleLine + bottom padding) / 2
  from the row's top: 14 (compact 11), also in a two-line row.
  With 5 pt above the title, the title's optical middle (between
  the middle of its capitals and of its lowercase:
  (capHeight + xHeight) / 4 above the baseline) is within 0.25 pt
  of c at 14. Everything
  that is not the title or inline with it is centred on c: the
  status dot, the chevron, the cluster and its +N, the close
  control; the icon; the window number and the clock, by the
  middle of their digits (their baseline at c + their
  capHeight / 2, so 0.6 pt above the title's baseline at 14/11).
  The runtime suffix is inline with the title and keeps the
  title's baseline.
- The icon is never stretched: the symbol at point size
  0.7 × title, weight medium, drawn at its own size, its image
  centred in the column and on c. At 14 that is a terminal about
  11 pt wide, the mockup's size.
- The clock, the minimum width and the footer keep their rules
  from "Two text sizes".
- The toggle: AppKit ends a toolbar item's glyph 13 pt from the
  docked sidebar's edge. The item's own view gets a 7 pt trailing
  inset, so the glyph ends at the 20 pt margin, over the dots. If
  that needs more than a constant inside the app's own item view,
  the 7 pt offset is accepted instead; the dots do not move.

The runtimes footer is untouched.

## The session menu with remote hosts (2026-12-05)

Mockup: `sessions-menu.html`. Shipped on 2026-12-05 in six units; docs/design-app.md ("One ko client", "Remote hosts",
"Sidebar", "Notifications") holds the built design.
The user approved the menu for planning on 2026-12-05. "The user"
marks what the user asked for or confirmed; the other details are
the designer's, and the items under **Open** are undecided.

- The user: the title's menu lists the sessions of every place,
  grouped by place: Local, then each connected host. A host that is
  not connected is one row; a click connects it and then shows its
  sessions. A "Connect to remote" item opens the connect dialog.
- The user: a click on a session switches this window to it and
  never opens a window. If another window already shows that
  session, the click brings that window to the front and does not
  change this one. A button at the right of each session row opens
  the session in a new window.
- The user: the title of a remote session is two lines, the
  session over the place.
- So a window is no longer one host's window: it shows any session
  of any connected place, and a connection belongs to the app, not
  to a window. This replaces "one window per remote request"
  (docs/design-app.md).
- **The component** is the app's own menu-like panel, because an
  NSMenu item cannot hold a second click target or stay open while
  a host connects. 300 pt wide, radius 11, 5 pt padding, anchored
  under the title at its left edge, the standard menu shadow.
  Rows 26 pt, 13 pt text, radius 6; the pointed or keyboard row has
  a 8 % label-colour fill (not the accent, so the row's button
  stays readable). A group header is 22 pt, 11 pt semibold,
  secondary: "Local", or the host as the user gave it ("How a remote
  host is named"). The header's
  text starts at the session names' x; a remote header has the
  remote icon in the check column (the user, 2026-12-05: the
  remote icon for connected hosts too, and more compact there), at
  the header's text size (11 pt), Local has none. The remote icon
  is the stock `cloud` symbol (the user's choice over the globe,
  `server.rack` and `display`). Up/Down move,
  Return activates, typing selects by prefix, Escape or a click
  outside closes; it closes after a session click, not after a
  host click.
- **A session row:** a 14 pt check column (✓ on this window's
  session), the name, then the button column. A session that no
  window shows has the new-window button there (22 × 20 pt, always
  drawn in the tertiary colour, secondary on the pointed row, its
  own fill when pointed at; "Open in New Window"; also Option-click
  and Option-Return on the row).
- **A session has one window** (the user, 2026-12-05: no new
  window for a session that a window already shows). A session
  that another window shows has the window mark in the button
  column, in the secondary colour, in place of the button; the
  mark is not a control and has no fill and no tooltip. This
  window's own session has the ✓ and an empty button column.
  Option-click and Option-Return on these rows act as the plain
  click: bring that window to the front, or only close the panel.
  The palette and the menu bar offer no second window for such a
  session either.
- **A group header** has a + at its right, in the button column:
  New Session in that place. It replaces the New Session item
  (the user: the only New Session control in the menu);
  ⌘N makes a session where this window's session is.
- **Hosts that are not connected** (the recent hosts) follow the
  groups after a separator: the cloud, 14 pt, in the check column and the
  host in the secondary colour. A click shows a spinner in the
  button column and keeps the menu open; when connected, the host
  becomes a group after the other connected hosts. A failure
  leaves the row, with the reason under it in red (11 pt, two
  lines at most); a click tries again. Connect to Remote Host…
  (⇧⌘K, the palette's Connect mode) is the last row of this group
  (the user, 2026-12-05), with no icon; with no recent host it is
  the group's only row.
- **Details for the build** (the designer's, 2026-12-05, for the
  unit's manager):
  - A group header is 28 pt: 6 pt of space over a 22 pt line. The
    first header has the same 6 pt.
  - The pointed row's fill is 8 % of the label colour in light and
    10 % in dark.
  - The panel's left edge is 6 pt left of the title text's left
    edge (a fixed window x, the same with the sidebar open or
    closed), so the names in the panel are to the right of the
    title's first letter by the check column. Its top is 2 pt
    under the title bar's 44 pt band.
  - Height: the panel grows to the window's content height less
    8 pt at the bottom, and then the rows between the first header
    and the commands scroll, with the overlay scroller; the
    commands group stays at the bottom. The headers scroll with
    their rows.
  - Keys: the panel opens with this window's session selected, and
    with no hover fill until the pointer moves. Up and Down go
    through the session rows, the host rows and the commands, skip
    the headers and the separators, and stop at the ends. Typed
    letters select the first session or host whose name starts
    with them, without case; the prefix clears after 1 s without a
    key. The header's + has no key in the panel: ⌘N is New Session
    in this window's place. Option-Return is the row's new window.
  - Symbols: the window mark is `macwindow`; Open in New Window is
    `rectangle.on.rectangle`; + is `plus`. The two row symbols are 12 pt
    regular, drawn in a 14 pt box.
  - The header's + is 9 pt semibold (10 × 10 pt), the size and
    weight of the title's chevron (the user, 2026-12-05: the
    12 pt + was too big). Reconnect (`arrow.clockwise`) in the
    same place has the same size and weight. The hit area stays
    22 × 20 pt, the hover fill covers it, and the glyph's centre
    stays on the header label's centre line, in the button
    column's centre. The spinner stays 12 pt.
  - The header and the title's second line show the host as the
    user gave it, always ("How a remote host is named"); they do
    not change when the connection resolves. A place with
    no session yet (the first snapshot is not here) shows its
    header and no rows. The title then keeps what the app's
    one-line title shows today before a session, and gets its
    second line with the first session. The title's chevron stays
    9 pt semibold, as built.
  - A click on this window's own session closes the panel and does
    nothing more, also when another window shows it.
  - Alignment (measured on the installed app's panel at 2×, the
    user's screenshot of 2026-12-05). One rule: a row's centre
    line is the middle of its text's capital height, and every
    glyph of the row is centred on it; a second text of the row
    shares the first text's baseline. Faults against it:
    the header's + is 1.25 pt under the label's centre line; the
    ⇧⌘K shortcut's baseline is 1.5 pt over the row text's
    baseline; the new-window symbol is 0.75 pt over its row's
    centre line. The ✓ and the cloud are right. Horizontal: the
    header label starts 2 pt right of the session names (a text
    field's inset), and must start at their x; the shortcut ends
    13.5 pt left of the button column's right edge, and must end
    at it (the right edge of the new-window symbol).
    "The right edge" is the ink: the symbol's image has about 2 pt
    of empty margin at each side (its `alignmentRect` does not
    report it), so the shortcut ends 2 pt left of the image box,
    by one constant for that symbol at 12 pt regular. No
    render-and-scan at run time.
  - A group whose place is still connecting (no model yet, such as
    Local at a cold launch) shows its header with the 12 pt spinner
    in place of the +, and no rows: the look of the outage's first
    state without sessions. A connected place with no session
    shows its header with the + and no rows. No "Connecting…" row.
  - A pointed or keyboard-selected host row shows a word at its
    right, in the secondary colour (11 pt): "Connect" on an idle
    row, "Try Again" on a failed row. The word is a hint, not a
    button: the whole row is the target. While the host connects,
    the spinner takes its place, pointed or not, and the red
    reason of the last failure goes away.
  - A switch to a session of another place changes the title at
    the click: the target session, and for a remote the place
    under it. The pane area shows today's "Connecting to HOST…"
    banner, with its timing as built, until the new model arrives;
    the sidebar and the tabs are empty meanwhile. If the connect
    fails, the title stays on the target and the banner has
    Reconnect (plan D3); the menu still works.
- **A connected host in an outage** (decision D1 of the session-menu plan;
  the designer's, mockup states 10 and 11; the user approved it on
  2026-12-05). The group keeps its place, its header and the sessions it
  had at the loss. The session names take the secondary colour;
  the ✓ and the button column stay as they were, and a
  click still switches or focuses, where the window shows the
  banner. While the link recovers by itself, a spinner (12 pt)
  takes the place of the header's +; there is no New Session
  there. When it needs the user (a refusal, a mismatch, a failed
  start), the reason is under the header in red, as under a host
  row (11 pt, two lines at most, from the session names' x), and
  Reconnect (the stock `arrow.clockwise`, "Reconnect") takes the
  place of the +; it acts as the banner's Reconnect, for every
  window of the host, and keeps the menu open. When the link is
  back, the names take the label colour and the + returns, with no
  animation. Disconnect stays in the header's context menu in
  every state.
- **Commands** after a separator: Rename Session…, Close Session
  (both for this window's session).
- **The title:** a local session keeps the one-line 15 pt bold
  title (the user). A remote session has two lines, centred in the 44 pt
  bar at the same x: the session, 13 pt bold, 16 pt line, the
  chevron after it; under it the host as the user gave it, 10 pt,
  secondary, 12 pt line. Each line truncates at its end, at the
  limit of "A long name" under the title bar's notes.
  The user@host label before the tabs goes away.
- **Open:** when a host disconnects (proposed: it stays connected
  while the app runs; Disconnect in the host header's context
  menu); where SSH's interactive prompts and the mismatch and
  identity sheets appear for a connection that no window shows
  yet; what a window shows when its host fails (today's banner
  with Reconnect, proposed unchanged); whether the palette's
  session rows follow the same switch-or-focus rule (proposed:
  yes).

## All sessions in the list (approved by the user, 2026-12-06)

The user asked for a mode where the sidebar shows every session,
with "the same design for session names". The mockup is
`all-sessions.html`. Everything below is the designer's reading and
proposal until the user confirms it.

- Each session is a section of the one-session list under its
  name. The name has the title's type: 15 pt bold on one line for a
  local session; 13 pt bold over the host, as the user gave it, at
  10 pt for a remote one. It has no chevron: the chevron is the title's menu.
- The session that this window shows has its name in the label
  colour; the others are secondary. Its windows' numbers follow the
  one-session rule; the other sessions' numbers are tertiary,
  because ⌘1–9 act on this window's session only.
- Order: the title's menu order. Local sessions, then each
  connected host's. Hosts that are not connected are not in the
  list; the menu has them.
- A click on a pane of another session shows that session in this
  window, or goes to the window that already shows it (the menu's
  rule). Such a session has the `macwindow` mark in its header.
- A click on a name folds the session to its name and one dot for
  each pane: error, waiting, running, idle; six, then +N.
- Pointing at a header shows a + at its right: New Window in that
  session.
- The user, 2026-12-06: the reading of "same design" is right;
  the mode is a setting; with all sessions shown, the sidebar's
  top band has no session title and no session menu; a session
  that is not this window's has a button on hover that opens it in
  a new window.
- The top band, docked sidebar open: the traffic lights, a + and
  the sidebar toggle only. The + is New Session (the user,
  2026-12-06: an always-visible control), at the place and in the
  style of the one-session mode's New Window +. It makes the
  session on the place of this window's session; Option-click has
  no second meaning. New Window is each header's + on hover.
- Sidebar closed, or floating over the terminal: the title bar is
  the one-session mode's, with the title and its menu (the user,
  2026-12-06: "when sidebar is closed we show same design in both
  modes").
- Hover on a header: + (New Window in that session), then, for a
  session that is not this window's, `rectangle.on.rectangle`
  (Open in New Window), the menu's symbol at the menu's size. The
  hover controls stand in place of the window mark.
- Approved by the user, 2026-12-06: Rename Session… and Close
  Session are a context menu on a session's name, for that
  session, and stay in the app's menus. Connect to Remote Host is
  the menu, its shortcut and the palette. Hosts that are not
  connected have no place in the list.
- The same context menu is in the one-session mode (the user,
  2026-12-06): a secondary click on the title bar's session title
  shows Rename Session… and Close Session for the current session.
  The primary click still opens the session menu, which keeps both
  commands.
- The setting was `app.sidebar.sessions: current | all`, default
  `current` (the user, 2026-12-06). The control at the sidebar's
  foot replaces it (the user, 2026-12-21; "What the list shows:
  the control at the foot"): `current` is its mode "current
  session" and `all` its mode "all windows".
- The user, 2026-12-06: keyboard movement does not change; a
  window cannot be dragged to another session; the mode has no
  runtimes footer.
- A connected host's outage (the designer's, approved by the
  user; after the menu's outage; states in `all-sessions.html`): while it
  reconnects, the host's sessions stay with names and titles
  secondary and dots at 45%, and a 12 pt spinner stands in each
  header's right column; a click on a pane switches to it and
  shows the connection banner. When it needs the user, the reason
  is under each of the host's session names, 11 pt red, and
  Reconnect (`arrow.clockwise`, 9 pt semibold) stands in the right
  column. The hover controls are absent in both states.
- An outage does not change a session's fold.
- Fold state (the designer's, approved by the user): for each window, for the app's run;
  a new session starts open. Folding this window's session does
  not change its focus.
- Metrics for the build (the designer's, 2026-12-06; T is the
  title size, D the detail size, defaults 14 and 11):
  - Local name: T + 1 bold, one line. Header height: the pane
    row's height + 2 (30 pt regular, 24 pt compact), the name
    centred.
  - Remote name: T − 1 bold on a 16 pt line over `user@host` at
    D − 1 regular on a 12 pt line. Header height: the local
    header's + 6 (36 pt, 30 pt compact), the two lines centred as
    one block.
  - Gap above a section that is not the first: 10 pt. The first
    header starts at the list's top inset, as the first row does.
  - The name starts at the window number column's left edge
    (20 pt from the sidebar's edge). The right column ends at the
    status dot's right edge (20 pt from the right).
  - Right column, from the right: the window mark (`macwindow`,
    D + 1 regular) at rest; on hover Open in New Window
    (`rectangle.on.rectangle`, D + 1 regular), then 8 pt, then +
    (`plus`, D − 2 semibold). Spinner 12 pt; Reconnect D − 2
    semibold. Each control's hit area is 22 × 20 pt, centred on
    its glyph. The name ends in its ellipsis 8 pt before the
    leftmost thing shown; the folded dots start 8 pt after the
    name and use the hidden-child cluster's sizes.
  - The reason line: D regular on a D + 3 line, at the name's x,
    under the header, ending 20 pt from the right, one line with
    an ellipsis.
- Colours: system semantic colours in both appearances, through
  `Chrome`. This window's session name: `labelColor`. Other
  names, `user@host`, an outage's names and titles:
  `secondaryLabelColor`. Other sessions' window numbers and the
  window mark: `tertiaryLabelColor`. Hover controls and
  Reconnect: secondary, label while pointed, no fill. Outage
  dots: each dot's own colour at 45% of its alpha. Reason:
  `systemRed`. Spinner: the stock small `NSProgressIndicator`.
- Behaviour for the build (the designer's, 2026-12-06, answers to
  the unit's planner):
  - Keyboard: arrows move over pane and record rows only, through
    all open sessions in list order; a header is never selected.
    Left and Right keep their row meaning. With this window's
    session folded, the list shows no selection; the first arrow
    selects the first or last shown row.
  - The whole header row folds on a click, except its controls.
    The context menu is on the whole header row too.
  - Folded dots: one for each pane that the list shows as a row
    (tiled panes). Floats and program records do not count.
  - A header's +: the new window is made in that session, and this
    window shows that session with the new pane focused, or the
    window that already shows it comes forward. Option-click is
    New Agent. Its directory and runtime come from the active pane
    of that session's active window; without one, the home
    directory on the host.
  - Outage: Rename Session… and Close Session are shown, disabled.
  - A connected place with no session, or with no model yet, has
    nothing in the list.
  - A TLS remote session's second line is the place's identity
    label, the one that the menu's group header shows.
  - The reason line is under the identity line; both name lines
    stay.
  - Narrow sidebar: the right column's controls never give way.
    The name shortens first, to 40 pt at least. Then the dots
    become +N alone. Then the dots go.
  - A folded remote header: the dots start 8 pt after the name and
    are centred on the name's line, not on the two-line block. The
    mockup draws them after the wider line; the rule here wins.

## All sessions, grouped by location (proposal, 2026-12-07, not approved)

Mockup: `locations.html`. The user's request: local sessions
first, as now; each location has its name, a line across the whole
sidebar, then its sessions; connected locations and recent ones
that are not connected; the latter show the name only; a click on
one connects, as in the session menu. The rest is the designer's.

- Local sessions have no location name.
- A location's header: the cloud (the menu's symbol) and the
  place's identity label, D semibold, secondary, 26 pt high, 16 pt
  above it. Under it a 1 pt separator line from edge to edge.
- A remote session's name under a location keeps its two lines,
  the name over the host as the user gave it, as in the ungrouped
  design (the user,
  2026-12-07, after a one-line variant). The order name, line,
  sessions is confirmed too.
- Recent locations that are not connected are last, one 26 pt row
  each, with one separator line over the first. Hover: the row's
  fill and "Connect". A click connects: a spinner; then the line
  and the sessions appear and the location keeps its place. A
  failure: the reason under the name in red, and Reconnect.
- A connected location's header shows + on hover: New Session on
  that host. The top band's + stays New Session on this window's
  place.
- An outage is on the location, not on each session: one spinner,
  or one reason and one Reconnect. The sessions stay, dim.
- A connected location with no session: its name and line only.
- A location's context menu, on its whole header row (the
  designer's, 2026-12-07; the stock context menu):
  - Connected: New Session; a separator; Disconnect. Disconnect is
    the session menu's command, with its rule for a window that
    shows a session of that host. The location then stays in the
    list as a recent one.
  - Reconnecting, or needing the user: Reconnect; a separator;
    Disconnect.
  - Not connected: Connect (Reconnect after a failure); a
    separator; Remove from Recent Hosts.
- Removing a recent location is that command only: no control on
  hover, no confirmation. The row goes at once. It removes the
  host from the recent hosts that the palette's Connect mode
  shows, the one list; Clear Recent Hosts there empties the
  sidebar's recent locations too. A connected location cannot be
  removed; disconnect it first.
- With no location, the list is the ungrouped one.

### Grouped by location: details for the build (the designer, 2026-12-07)

- Order: a recent row keeps its place while it connects and when
  it fails. On success it becomes a connected location at the end
  of the connected ones. A click does not reorder the idle recent
  rows.
- Local has no location header, so a Local outage keeps the
  ungrouped design: the spinner, or the reason and Reconnect, on
  each Local session header.
- Metrics (D is the detail size): a location header and a recent
  row are 2 × D + 4 high (26 pt), in both densities. 16 pt above a
  location header. 4 pt under a connected location's line. Before
  the first recent row: 16 pt, the 1 pt line, 4 pt. Session
  headers under a location keep the 10 pt section gap; the
  mockup's 6 pt is not the rule.
- The cloud is D + 2 (13 pt) in both states, at the 20 pt margin;
  6 pt to the name; the right column ends 20 pt from the right.
  The reason is one line with an ellipsis, D on a D + 3 line, at
  the name's x. Reconnect is the icon alone (`arrow.clockwise`,
  D − 2 semibold); "Connect" is text, D regular, secondary.
- Colours, both appearances, through `Chrome`: the line is
  `separatorColor`; a recent row's hover fill is the session
  menu's (8% light, 10% dark), inset 10 pt from each side with the
  row selection's radius. A connected header has no hover fill.
  Its + is hidden during an outage: the spinner or Reconnect is
  there.
- A connected location with no model yet: the header with a
  spinner in the right column, and the line; no rows.
- A recent row that connects: its menu has Connect, disabled, a
  separator, Remove from Recent Hosts. Remove, and Clear Recent
  Hosts, stop the attempt; the row goes and no location appears.
- The menus are stock AppKit context menus; the mockup fixes
  their items and their anchor row only.

## How a remote host is named (the user, 2026-12-07)

A remote host is shown everywhere by the connection string that
the user gave: the ssh alias (`ahrefs-devbox-uk`), the
`user@hostname` that they typed, or the https destination
(`ko.popp.works`). It is never the resolved identity
(`me@61.16.25.151`), and it does not change when the connection
resolves. This is the label of: the session menu's group headers
and host rows; a location's header and a recent row in the
sidebar; the second line of a remote session's name, in the title
bar and in the all-sessions list; the palette's hosts; the
connection banner and the outage texts.

Where these notes and the mockups write `user@host` or "identity
label" for a remote place, read this string. The mockups'
`andrey@devbox` stands for a host that the user typed that way.
Two places with the same string are one place.

## Window tabs in the Koa look (`tabs.html`)

The user chose form A, the band, from four drawings (2026-12-12).
It is a design choice, not an authorisation to build; it belongs
with the flat sidebar of `flat.html`, which is not approved.

- The strip is 44 pt high with one 1 pt line (18%) at its foot.
- A tab is a square cell of the strip's whole height. The tab on
  the screen has the 12% accent tint and a 2 pt accent line at
  its foot. No rounded shape, no stroke, no gap between tabs.
- A tab: 14 pt inset, the window's number (10 pt code font,
  faint), 6 pt, the name (12 pt, secondary; main colour on the
  screen's tab and on hover), then a fixed 16 pt slot for the
  mark, 6 pt from the tab's end. The name is cut at its end.
- The marks are the sidebar rows': working dots, orange dot, red
  dot, green check; nothing for a quiet window. The pointer on
  the slot shows × in the mark's place (as shipped, the slot
  only, not the whole tab).
- Widths, scrolling, the plus, drag and Cmd-1..9 stay as shipped
  (`WindowTabs.swift`: the room divided by the count, 85 to
  220 pt, then the strip scrolls).
- When the tabs' width is under 110 pt, no tab shows its number
  (user, 2026-12-12: "drop the number"), so the name has the
  room. All tabs change together, because they share one width.
  Which marks show in which sidebar mode is as shipped.

## The flat sidebar: six choices (user, 2026-12-12)

From `flat-decisions.html`, the user chose 1A 2B 3A 4A 5B 6B.
`flat.html` has them as its base. They are design choices, not an
authorisation to build.

1. The flat look: the focused row is a band (12% accent tint, a
   3 pt accent bar at the edge); windows are apart by space; the
   working mark is the three dots; the session name is 16 pt 600.
2. A remote session's connection string is under its name.
3. No icons before the titles.
4. The sidebar has the pane's background and one 1 pt line (18%)
   at its edge; no shade.
5. Titles are 14 pt on a 19 pt line.
6. A row with nothing on its second line is one line high. This
   replaces the earlier rule that every row keeps the second line.

Not drawn yet in this look: the keyboard selection, the hover
controls, the current-session mode, the floating sidebar, a
location's reconnecting and needs-action states, removing a recent
location and the location's menu, and the session title beside the
tabs with the sidebar closed. The vertical alignment of number and
title is not settled.

## The flat sidebar: parts (`flat-parts.html`; user, 2026-12-12)

Chosen so far; design choices, not an authorisation to build.

- Keyboard selection: a 1 pt accent outline inside the selected
  row, no fill and no bar (form B). The focused pane's row keeps
  its band.
- One session at a time: the session's name is large (16 pt 600)
  in the sidebar's top strip, with ⌄. Its menu stays the native
  rounded macOS menu, not koa's webview Popup. The same holds for
  the location's right-click menu (designer's reading).
- The floating sidebar is a rounded card set in from the window
  (form B), with a 1 pt accent edge while it has the keyboard.

- With the sidebar closed, the session's name before the tabs is
  large too (16 pt 600, form B), with ⌄ and the same menu.

- Hover controls, as drawn: the pointer on a row's mark shows ×
  in its place; the pointer on a session's head shows ↗ (open in
  a new window) before its marks; + is always there. Text only,
  the main colour under the pointer, no fills.
- A location that is not connected, as drawn. Reconnecting: the
  word "reconnecting" after the name and the three dots in place
  of +, its sessions at half strength, still clickable. Needs
  action: the reason in the error colour and an accent
  "Reconnect" word under the name, sessions at half strength. A
  recent location: its name only, faint; a click connects.
- A recent location shows × at its right under the pointer; a
  click removes it with no question (form A). The right-click
  menus: connected: New Session, Disconnect; recent: Connect,
  Remove from Recent.

Dark, checked 2026-12-12, two corrections: the sessions of a
location that is not connected are at 65% in dark (50% in light:
half strength was too weak on the dark background); the floating
card has no shadow in dark and a 1 pt edge at 30% on all four
sides (the Popup's rule), with the accent edge inside it while it
has the keyboard.

All parts of `flat-parts.html` are chosen.

Vertical alignment (`flat-align.html`; user, 2026-12-12, form A):
the window number and the clock stand on the title's baseline.
The status mark's middle is on the middle of the title's
capitals. This settles the "centred visually" question.

## Answers to the planner (2026-12-12)

The planner asked 25 questions; my answers are built into the
sidebar, and docs/design-app.md describes the result (the colours,
the surface, the rows, the session heads, the locations, the strip
and the tabs). Corrections to the notes above: only the floating
card's contents are flat; it keeps the shipped radius (18 pt),
hairline and shadow, so the 12 pt radius and the "no shadow in
dark" note do not hold. Its inset and its edge are in "The floating
card's inset" and "No focus edge around the sidebar" below. The
edge line keeps the shipped strengths (28% light, 18% dark). The
mockup's "⌘P" in the top strip is not a control. The user's answers (from @ko, 2026-12-12): the default
`detail_font_size` is 10; one density (rows 23 and 37 pt), and
`app.sidebar.density` goes; in all mode the "+ new session" row
replaces the strip's +, only the toggle stays there, and the row
makes the session on Local. Also theirs: the palette keeps its
green dot and the system colours; the working dots are at rest in
tabs; the error ink is only for the error status; the reason
line, "+ new session" and ↗ are D + 1. It was built in four units
and one batch of the user's demo feedback on the branch
`sidebar-flat`.

## A remote session's host line (the user, 2026-12-12)

In the all-sessions list a remote session's head has no host line:
its location's label already shows the connection string. The
remote head is the same as a local head, the name only, 34 pt.
This replaces choice 2 ("the connection string under its name")
for that list. In the current-session mode and with the sidebar
closed, the title keeps the host line under the name, because no
location label is on the screen there.

## The strip's height and its alignment (user, 2026-12-12)

The user, at the closing demo: "can we make things more compact
vertically?", then "38 is good but make sure you review all
alignments". `strip.html` shows 52, 38 and 28 pt; its "Centre line"
switch draws the line the rule below names.

- The window's top strip is the compact toolbar: 40 pt on macOS
  27.2.1, windowed and full screen (measured; the mockup's 38 pt
  was an estimate). The cells use what the window gives. The open sidebar's top strip has
  the same height.
- The session name is 14 pt 600 (it was 16 pt); its ⌄ keeps its size
  and its gap and follows rule 4 below.
  The remote title is one line: the name, then the connection string
  at D+1 in the secondary colour on the name's baseline; the string
  is cut first, at its end.
- The band, its 2 pt accent foot and the 1 pt foot line do not
  change; they are the strip's height.

One alignment rule for the strip and for the rows; it replaces form
A where the two differ:

1. A strip or a row's first line has one centre line. In the strip
   it is the strip's middle. In a row it is the middle of the
   title's capitals.
2. The main text (session name, tab title, row title) has the
   middle of its capitals on the centre line.
3. Text that is read with the main text stands on its baseline: the
   window number before a title (row and tab), the connection
   string after the session name.
4. Everything that is not text has its ink's middle on the centre
   line: the window buttons, the sidebar toggle, the status marks,
   the working dots at rest, the check, the ×, the +. A row's
   fold mark (› folded, ⌄ open) is such a mark too, also when it is
   drawn as text: it stands beside the folded children's dots, so
   its ink's middle is on the row's centre line, not on the title's
   baseline and not on the lowercase middle of rule 6 (user,
   2026-12-12: the mark sat lower than the dots).
6. The ⌄ after the session name has its ink's middle on the middle
   of the name's lowercase letters (half the font's x-height above
   the baseline), 6 pt after the name's ink. The user, 2026-12-12:
   on the baseline it "looks too down", on the capitals' middle it
   is "too up, not centered visually": a name is mostly lowercase,
   and the eye centres the mark on the letters beside it. This
   replaces unit 3's "lowest ink on the baseline".
5. Small text that stands beside marks and not beside the main text
   has its digits' middle on the centre line: the clock and "+N".

The tests measure the drawn ink, with 0.5 pt of tolerance.

## The floating card's inset (user, 2026-12-12)

The user at the closing demo: the floating sidebar "should have
some margin from outer window border". "Answers to the planner"
above was wrong to call the inset "AppKit's": the shipped card had
none. The rule, as form B of `flat-parts.html` drew it:

- Windowed: the card is 6 pt in from the window's left, top and
  bottom edges. Its right edge is at the sidebar's width, so the
  toolbar's items and the tabs keep their places.
- Full screen: the card starts 6 pt below the strip's foot line,
  6 pt from the left and the bottom.
- The margin shows the pane's paper. Radius 18 pt, the hairline,
  the shadow and the 1 pt accent edge are the shipped ones, on all
  four sides.
- The rows are laid out in the card and clipped inside its
  hairline; the hairline and the accent edge draw on top of every
  bar and band of a row.
- Known and accepted: in full screen AppKit's split view draws its
  1 pt divider at the sidebar's width, beside the card and across
  the gap above it (docs/known-issues-app.md). No cover view.

## No focus edge around the sidebar (user, 2026-12-12)

The user at the batch demo: "let's not render focus ring around
sidebar both in float and docked mode". The 1 pt accent edge that
the sidebar showed while its list had the keyboard is gone:
docked, floating, windowed and full screen. This replaces every
"accent edge" of the floating card and of the docked sidebar in
the sections above.

- The floating card keeps its hairline and its shadow, the same
  with and without the keyboard.
- The keyboard's cue is the row: the 1 pt accent outline of the
  selected row (the user's choice of 2026-12-12), and the panes'
  look under sidebar focus (no pane shows as focused).

## Built values that only these notes hold (2026-12-12)

Approved values from my answers to the planner. The code has the
numbers; docs/design-app.md does not repeat them, so this is their
design record. T is `app.sidebar.font_size` (14), D is
`app.sidebar.detail_font_size` (10).

- The code font is the system's monospaced font (SF Mono), with
  tabular digits.
- The theme's mixes, each the ink (the terminal's foreground) mixed
  into the paper (its background): secondary 65%, faint 45%, strong
  30%, line 18%.
- A session head (all-sessions list): 34 pt with 10 pt above; the
  name at x = 12, T + 2 at weight 600 on a 22 pt line, 8 pt under
  the head's top. `↗` under the pointer: D + 1, ink, 10 pt before
  the head's marks.
- "+ new session": a 22 pt row, D + 1, secondary, at x = 12.
- A connected location: 26 pt with 10 pt above it; a 1 pt line at
  its top, across the sidebar; the label at x = 12, code font at D,
  faint. Reconnecting: the word `reconnecting` 8 pt after the name,
  faint. Needs action: the reason in the error colour and
  `Reconnect` in the accent, underlined, 10 pt after the reason;
  D + 1 on a line D + 6 high.
- The dragged tab: the same square cell, paper, a 1 pt strong edge;
  in a light theme the shadow 0 8 24 at 22% black, in a dark theme
  no shadow.

## A working agent's mark is the green dot (user, 2026-12-12)

The user: "let's replace typing dots in sidebar with green
indicator". A working row beside a gray folded-children circle
read as not working: three faint dots do not say "active".

- In the sidebar, a row with the working status has the running
  mark: the 6 pt dot in the theme's running colour (palette colour
  2; #008550 in kido-light, #05ab69 in kido-dark). It does not
  move. This holds for pane rows and record rows alike, and it is
  the same dot that a running job has.
- Place: the row's trailing mark slot, its ink's middle on the
  row's centre line (rule 4 of "The strip's height and its
  alignment"); the clock ends 6 pt before it, as before any 6 pt
  mark. The pointer on the slot shows × as before.
- The folded-children cluster does not change (it already shows a
  working child as the running dot).
- The three dots stay where they mean "in progress", not a status:
  a location that reconnects, a session that starts.
- The tabs too (the user, 2026-12-12: "Yes"): a tab whose mark is
  working shows the same 6 pt dot in the theme's running colour, in
  the tab's mark slot, centred as its other marks. No tab has the
  three dots any more. Which tabs show a mark at all does not
  change.
- The accessibility text does not change ("working").

This replaces "the working mark is the three dots" and the bouncing
working dots for the sidebar's rows in the sections above.

## The focused pane's children have a paler tint (user, 2026-12-13)

Mockup: `hierarchy.html` in the design worktree
(`~/Workspace/kido-design/app/design/sidebar/`), form A. The user,
after Koa's topics widget: "highlight the whole hierarchy ... with
a less pronounced tint"; of the two forms the user chose A.

- The focused pane's row keeps its band (accent 12% into the paper)
  and its 3 pt accent bar.
- Every row under the focused pane's row (its program records,
  at every depth) has a paler band:
  the accent at 5% into the paper, from edge to edge, and a 2 pt
  bar at the left in the accent at 35% into the paper, in the place
  of the active window's gray bar.
- The other panes of the same window keep the gray bar and no
  fill. A window with one pane and no children shows nothing new.
- Folded children have no rows, so nothing is tinted.
- The designer's details, not the user's: in a dark theme the paler
  band is the accent at 8% (5% does not show on #171717); when a
  child record is the selected one, the strong band and bar are on
  that record, and the pane's row and its other children have the
  paler band.
- The keyboard's outline, the hover ×, the marks and the alignment
  rules do not change. The floating card clips the paler band as it
  clips the strong one.

## What the list shows: the control at the foot (`filter.html`; the user, 2026-12-21)

The request (the user, through @ko): the setting
`app.sidebar.sessions` (`current`, `all`) goes. A control at the
bottom of the sidebar selects what the list shows, with a third
mode, the current location. The captures are in `filter-shots/`,
each with light at the left and dark at the right. The list, the
strip and the Runtimes footer of the mockup are drawn to the
measures of the shipped snapshots (kido-app/0.38.8); the Swift code
is the reference for them. Only the control and its menu are new.

### The three modes

| Mode | The list | The strip (docked, open) | Runtimes footer |
|---|---|---|---|
| current session | today's `current` | title, ⌄, + | yes |
| current location | the sections of today's `all` for one location | the toggle only | no |
| all windows | today's `all` | the toggle only | no |

The current location is the location of the session that the window
shows. The mode adds no new row kind:

- Local: Local's sessions, then the row "+ new session". No
  location name, no other location, no recent host.
- A remote host: the location header of `all` (the host's exact
  name, its +, its "reconnecting" and reason lines), then its
  sessions. No "+ new session" row, no recent host. The header is
  the first row, so it has no line above it.
- When the window changes to a session of another location, the
  list follows.

Session heads, folding, the click that changes the session, the
keyboard, the outage states and the title bar with the sidebar
closed or floating are those of `all`.

### The control

- The last line of the sidebar in every mode, docked and floating.
  It does not scroll. The list, and the Runtimes footer in the
  current-session mode, end at its line.
- Height: 30 pt under a 1 pt full-width line in the divider colour
  (the line of a location header). At another detail size D: D + 20.
- Contents: the filter symbol (three centred bars of 9.6, 5.8 and
  2.2 pt, 1.25 pt strokes with round ends, 3.3 pt apart; ink 11 pt
  wide and 8 pt high) with its right edge at x = 26, the right edge
  of the window numbers; then the label at x = 32, the edge of the
  titles. The label is in the action font (D + 1, 11 pt), in the
  secondary colour, lowercase: `current session`, `current
  location`, `all windows`. The symbol has the label's colour. Its
  ink spans the label's letters from the top of "l" to the baseline
  (measured: symbol 541.0–549.0, label 540.75–549.5).
- The label is cut at its end 8 pt before the right edge. All three
  labels fit at the smallest width (256 pt).
- The whole line is the target. Pointer on it, or the menu open:
  symbol and label in the text colour; no fill, as for the other
  text controls of the flat sidebar.
- A click opens a native menu (`NSMenu`), its bottom 4 pt above the
  line and its left edge 8 pt from the sidebar's edge. The mode in
  use has the check mark. A choice changes the list at once, with
  no animation, and the list scrolls so that the row of the focused
  pane is visible.
- Floating: the same line inside the card; the card's corners cut
  the line's ends, not the symbol.
- A long list is cut at the line. At its end the list has 8 pt
  under its last row.

### Keyboard, menus, palette

- Down from the last row of the list goes to the Runtimes header
  when the section exists, as today, and then through its rows to
  the control. Without the section, Down from the last row goes to
  the control. Up goes back.
- On the control: the sidebar's selection outline (1 pt accent,
  inside the line's box). Return or Space opens the menu; in the
  menu the arrows and Return are the system's. Escape in the menu
  closes it and keeps the control selected. Escape on the control
  leaves the sidebar, as on a row.
- View menu, after Focus Sidebar and a separator: the three
  commands, with the check mark on the mode in use. No shortcuts.
- The palette lists the same three commands, as it lists every menu
  command.

### Storage (designer's ruling)

The choice is app-wide: every window shows the same mode, and a new
window starts in it. It persists in the user defaults, beside
`sidebarCollapsed` and `runtimesCollapsed`. `app.sidebar.sessions`
goes from the configuration with no replacement key. The default is
the current session.

### The two choices (the user, 2026-12-21: "as recommended")

The user chose A for the menu and B for the Runtimes footer. The
user saw the rulings of "The three modes" and "Storage" in the same
message and did not change them; they stay the designer's rulings.

1. The words of the menu (`menu-a.png`, `menu-b.png`).
   A: the three sentences of the request in title case, "Show
   Windows from the Current Session", "Show Windows from the
   Current Location", "Show All Windows". The View menu and the
   palette use the same three, so one wording serves all places.
   The menu is about 300 pt wide and extends over the pane.
   B: a title "Show Windows From" and three short items; the View
   menu and the palette still need the sentences.
   Chosen: A.
2. The Runtimes footer above the control (`rt-shipped.png`,
   `rt-grid.png`). The footer is older than the flat list: its line
   stops 7 pt before each edge, its label starts at x = 18, its
   swatches at x = 23. A: as shipped. B: on the list's grid: a
   full-width line, the label at x = 14.5 (the session names), the
   fold mark in the mark column (8 pt from the edge), the swatch in
   the number column, the name at x = 32. Chosen: B, because two
   different lines 28 pt apart look like a fault. The footer's
   texts, colours, row heights, states and actions do not change
   (`app/design/runtimes-section/NOTES.md`); only these x positions
   and the line do, docked and floating. The counts stay
   right-aligned before the fold mark, as shipped, and move with
   it: they end 28 pt before the edge (shipped: 36 pt), which
   keeps the shipped gap of about 11 pt to the open mark.

### Corrections from the review of the build (2026-12-21)

- The label's ink starts on the titles' ink edge (x = 32.5 at
  11 pt). A text field at x = 32 puts it at 34.5, because of the
  cell's 2 pt inset; that is a fault.
- The menu's place is a request (4 pt above the line, 8 pt from
  the edge); AppKit decides the result. The build's captures show
  4.5 pt and 7.5 pt, and both are accepted.
- The first form of the mockup drew the footer's counts directly
  after the label. The shipped footer has them right-aligned
  before the fold mark; the mockup now agrees.

### Not drawn

The View menu and the palette rows; the control at another detail
size; the list after a mode change with the focused row far down;
fullscreen. The outage frames copy the approved states of `all`.
