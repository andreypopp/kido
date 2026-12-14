# Drag a pane to another window through the sidebar

Mockup: `sidebar-drop.html`. Approved for implementation by the
user through @ko, 2026-12-13.

The user's decisions (2026-12-13):
- A dragged pane held over a sidebar row of another window of the
  same session shows that window after a short delay (spring-load).
- The row is not a drop target. A release on any row, a session or
  location head, empty space or any other non-target does nothing:
  the drag ends, the pane stays, the source window is shown.
- In the window shown, the drop targets are the pane-edge targets
  of a relayout inside one window.
- The last pane moved away closes its window.
- The delay is 600 ms.
- Follow-up, a later unit: the title-bar tabs are spring-load
  targets too.
- Collapsed sidebar: no special handling; a drag to the window's
  edge does not open it. A floating sidebar that is open takes the
  drag as the docked one.

The designer's rules (in the mockup that the user accepted; the
user did not rule on each):
- The target is a window: all rows of that window get a 1 pt accent
  outline and a pale accent fill (8%) while the pointer is on any of
  them, record rows too. No insertion line.
- Delay: 600 ms with the pointer on that window's rows; moving to
  the rows of another window starts the time again. No progress
  mark. The switch has no animation; the outline stays while the
  pointer is on the rows.
- After the switch the drag goes on with the edge targets and the
  ghost of a relayout inside one window.
- Refuse (faint for the whole drag, no outline, "not allowed"
  pointer): rows of another session or host, session and location
  heads, "+ new session", stopped sessions, empty space. The rows
  of the window that is shown take no outline.
- A release on the sidebar, on the source pane, or Escape cancels:
  the pane stays and the source window is shown again.
- Over the sidebar the ghost is a chip with the pane's name.
- The last pane moved away closes its window. After the drop the
  moved pane has the focus; Back/Forward gets one entry.
- Floats and ko_tui: unchanged.

## The pass after the relayout review (its rules 9, 11 and 12, now in docs/design-app.md, the drag section; the designer's, 2026-12-13)

- One vocabulary (rule 9). A line is "between"; a tint is "this
  region"; an outline on rows is "into this window"; a ghost or a
  chip is the dragged pane. The rows' outline keeps its 8% fill: it
  tells the mark from the keyboard's one-row outline.
- After the switch the destination shows the marks of a relayout in
  one window, not a new one: the 4 pt accent bar on a pane's edge
  (dock), the tint on the window's half (dock at a window edge). The
  mockup's state 2 drew a half-pane tint and a ghost; both are
  corrected.
- The chip is the pane's mark from the first frame over the sidebar
  to the drop: it stays at the pointer in the destination window.
  No ghost there (no pop out after a spring-load). Before the
  sidebar, in the source window, the drag is as today.
- Cursor: each pane drag holds the closed hand from its 4 pt start,
  the tiled grip too. "Not allowed" over each place where a release
  cancels and no spring-load is offered: refusing rows, heads, empty
  sidebar space, the rows of the window that is shown, the tabs
  band. Over a window's rows that spring-load: the closed hand.
  This replaces "no pointer change" for the own window's rows.
- Rows that refuse by a rule the user has yet to answer (a zoomed
  window) take the same faint look as another session's rows.
- A grip that can do nothing is drawn disabled at 35%, as the Float
  button (rule 4), never hidden.
- Tooltips (rule 11): each toolbar button has its label as a
  tooltip, the Float/Dock button too. `floats/NOTES.md`'s "none" is
  wrong against the product.
- Rule 12: a drag from a sidebar row or a tab is the windows' order
  (block image, insertion line); a drag from a pane is the pane
  (chip, outline). The two marks never show together.

## Palette: "Move Pane to Window…" (decided 2026-12-13 by @ko, to whom the user delegated: approved as drawn)

Mockup: `move-palette.html`. It ships with the drag, as the
keyboard's route (the review's rule 10).

- Root row "Move Pane to Window…", after "Dock Pane" / "Float
  Pane". No default key, so not in the Shell menu. It acts on the
  focused tiled pane. The row is absent while a float has the
  focus (Dock Pane is its route), while the window is zoomed, and
  when the session has no other window and the pane is its window's
  only tiled pane. With session floats (floats belong to the
  session, not to a window) a window's only tiled pane may move to
  another window; its window then closes.
- Step 1, chip "Move Pane", placeholder "Window": the other windows
  of the pane's session in the sidebar's order. A row is the
  window's number in the icon column (code font), the name of its
  first pane as the title and the names of its other panes as the
  detail. Typing filters by these names and the number. A zoomed
  window is faint with the detail "zoomed"; Return on it does
  nothing. Last row "New Window", in the action colour, detail "the
  pane alone": the pane moves into a new window after the current
  one (`break_pane`); it has no step 2. Absent when the pane is its
  window's only tiled pane.
- Step 2, chip "Move Pane › N", placeholder "Place": six rows.
  "Right of NAME" (first, the default), "Below NAME", "Left of
  NAME", "Above NAME", where NAME is that window's last active
  tiled pane (the place of Dock Pane), then "Right edge of the
  window" and "Bottom edge of the window". Each has a 22×14 pt
  picture of the side in the icon column. Return, Return is so the
  move with no thought. Escape, or Backspace in the empty field,
  goes back to step 1.
- After the move: the palette closes, the destination window is
  shown, the moved pane has the focus, one Back/Forward entry. A
  refused edit shows the pane-area card, as a drag's.
- No centre swap and no left or top window edge in the list: the
  drag has them; the list stays short.
- Decided with it: two steps with the default first; the six place
  rows; "New Window · the pane alone" in step 1.
- The same rule for the grip (it replaces the float condition of
  the review's rule 4): the grip of a sole tiled pane is enabled
  when the session has another window, else drawn disabled at 35%.
