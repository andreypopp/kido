# Review: the interactions that relayout panes in Kido.app

This is a consistency review, made before the drag of a pane to
another window through the sidebar
(`~/Workspace/kido-design/app/design/pane-drag/NOTES.md`). The base is
`origin/main` 22d21367b. The sources are the code (`app/App`,
`ko_client/src/edit.rs`, `ko_tui/src`), `docs/design-app.md` ("Panes",
"Float windows", "Sidebar", "Navigation history"), `docs/design-ko.md`
and the design notes (`floats/NOTES.md`, `pane/NOTES.md`,
`pane-drag/NOTES.md`). Nothing was run: each statement comes from the
code and the docs. Ghostty's default key bindings are from memory,
because the submodule is not in this worktree.

"D" marks an item for the designer (look). "B" marks behaviour.

## 1. The interactions

| # | Interaction | Trigger | Edit |
| --- | --- | --- | --- |
| 1 | Dock beside a pane | grip (≡) drag, outer quarter of a tiled pane | `dock` |
| 2 | Swap | grip drag, centre of a tiled pane | `swap` |
| 3 | Dock at a window edge | grip drag, 22pt band inside the tiled area's edge | `dock_window` |
| 4 | Pop out | grip drag outside every target, or with Option anywhere | `float` with geometry |
| 5 | Float Pane / Dock Pane | toolbar button, Shell menu, ⌥⌘F, palette | `float` / `unfloat` |
| 6 | Move a float | drag by the move band or the padding | `float` x, y, on the drop |
| 7 | Dock a float by drag | the same drag with Option, over a tiled pane | `dock` |
| 8 | Resize a float | drag of an edge or a corner | `float`, streamed |
| 9 | Resize tiled panes | divider drag; Ghostty's `resize_split` keys | `resize_pair`; `resize_by` |
| 10 | Equalize | Ghostty's `equalize_splits` key only | `equalize` |
| 11 | Split | toolbar (right, down), Shell menu, ⌘D, ⇧⌘D, palette, Ghostty `new_split` | `split` |
| 12 | Zoom | toolbar, Shell menu, ⇧⌘↩, palette | `toggle_zoom` |
| 13 | Close Pane | toolbar ×, ⌘W, palette; Option: Force Close | `DELETE` pane |
| 14 | Reorder windows | drag of a window's rows in the sidebar; drag of a tab | `reorder_windows` |
| 15 | New: pane to another window | grip drag, held on the sidebar rows of a window | `dock` (design in progress) |

Not in the app: break a pane into a new window (`break_pane` exists in
`ko_client`, and `WindowOwner` has its failure title, but nothing
sends it), swap by key, a session reorder (`docs/design-app.md` says
so), a rotate (no client has one), a move or resize of a float by key.

### 1.1 Preconditions and disabled states

| # | Single tiled pane | Zoomed | Source is a float | Scope |
| --- | --- | --- | --- | --- |
| 1-3 | grip enabled, no target, no ghost: the drag does nothing | grip disabled (35%) | a float has no grip | the shown ko window of the own Kido window only |
| 4 | no ghost | grip disabled | no | own ko window |
| 5 | Float disabled (35%); the menu item is disabled; no palette row | disabled, both titles | Dock Pane; with no tiled pane, disabled | own ko window; Dock shows that window first |
| 6, 8 | does not apply | a float drags while its window is zoomed | yes | the float's window |
| 7 | does not apply | a zoomed destination offers no target | yes | each Kido main window of the same server and session that shows a ko window |
| 9 | no divider | no divider; a resize key ends the zoom | key: unavailable while a float is key | own ko window |
| 11 | enabled | enabled; the select of the new pane then ends the zoom | toolbar has no split; menu unavailable | own ko window |
| 12 | enabled (a unit in progress disables it) | toggles | hidden on a float | own ko window |
| 14 | does not apply | does not apply | a float has no row | the same session only |

A child pane has no special rule: it floats, docks and moves as any
pane (`docs/protocol.md`, section 7). Other sessions and other hosts
are never targets. `Reorder.claim` permits one gesture at a time among
pane, tab and sidebar drags.

### 1.2 Feedback, end and cancel

| # | Feedback while it runs | At the end | Cancel |
| --- | --- | --- | --- |
| 1 | 4pt accent bar on the pane's edge; starts after 4pt; no drag cursor | one edit; sizes from the server; **the selection does not change**; no history entry | Escape (the grip is first responder), a second click, a drop on the source, a drop on a float |
| 2 | accent tint on the whole target | as 1 | as 1 |
| 3 | accent tint on the half of the window | as 1 | as 1 |
| 4 | ghost outline (pane size, at most 60% of the area, at least 20×6 cells), a child window that passes the window's edge | the float is the active pane | as 1 |
| 5 | none | the moved pane is selected through `perform(.jump)`: a history entry when the selection changes | does not apply |
| 6 | the float window follows; closed hand; starts after 4pt | one edit; the float keeps a local frame; the press selects the float | Escape or a second click: the float returns |
| 7 | the bar of 1 in the destination's pane area; only pane edges, no centre, no window edge | the receiver selects the pane with `ko_client_select` directly (no history entry) and becomes key; the source window selects the repaired focus | as 6; a refused edit shows a card |
| 8 | the frame follows at once; resize cursor | edits are already applied | Escape stops more edits; the applied ones stay |
| 9 | the divider follows per cell; resize cursor | edits are already applied | none |
| 11 | none | the new pane is selected | does not apply |
| 12 | the toolbar glyph changes | the zoomed pane is selected | does not apply |
| 13 | a sheet when a program runs (on the float's own window for a float) | the server repairs the focus; the last pane closes its window | Escape in the sheet |
| 14 | sidebar: drag image of the whole block, insertion line, "not allowed" cursor off target, the dragged block folds; tab: the tab moves live | the order holds on screen until the layout shows it; no selection change | Escape; a refused edit shows a card |

### 1.3 The top pane under the title bar

- With the docked sidebar open the window has no band, and the top
  panes start at the window's top edge. The toolbar rests 8pt below
  it. The window drags only by the sidebar's top band, so the grip
  does not compete with a window drag. The top window-edge target is
  the first 22pt of the tiled area.
- With the sidebar closed or floating, the tabs band is above the
  terminal area. A grip release on the band (or on the docked
  sidebar, or outside the window) is "outside every target", so it
  pops the pane out there (`WindowView.updateDrag`).
- A float's move band is its top 22pt and 6pt above its frame. A
  committed float frame stays below the separator; a local frame
  does not.
- The floating sidebar card lies over the panes. `dropTarget` does
  not know the card, so the left window-edge band and the pane edges
  under the card are live targets during a grip drag.

### 1.4 ko_tui, for comparison

ko_tui has no pane drag. It has keys for each edit: split (`%`, `"`),
zoom (`z`), float toggle (`*`), break (`!`), swap with the previous or
next pane (`{`, `}`), equalize (`E`), resize (`R` mode and arrows), and
a divider drag. A split of a zoomed window ends the zoom first. Float
is not refused while zoomed. `*` docks beside the window's focus, then
the last pane; the app docks beside the parent, then the last active
tiled pane.

## 2. Inconsistencies and one rule for each

1. **Focus after a move (B).** Float, Dock, pop out, the float's
   Option dock and a split select the pane that moved or appeared. A
   grip `dock`, `swap` or `dock_window` selects nothing: when pane A
   is active and the user drags B, A stays active. The grip press
   does not select its pane, but each other toolbar button and a
   float's press do. The new design says "the moved pane has the
   focus".
   *Rule 1: after each relayout that moves a pane, the moved pane is
   the active pane, by every route. For a swap it is the dragged
   pane.*

2. **History (B).** Float Pane and Dock Pane go through
   `perform(.jump)` and can record an entry. The float's Option dock
   into another window selects with `ko_client_select` and records
   nothing. The new design says "Back/Forward gets one entry".
   *Rule 2: a relayout inside one ko window records nothing. A
   relayout that moves a pane to another ko window records one entry,
   by every route (the float's Option dock too).*

3. **Zoom (B).** While zoomed: the grip, Float Pane and Dock Pane are
   disabled; a zoomed destination gives a float no target; a split
   and a resize key are enabled and end the zoom. ko_tui ends the
   zoom for a split and does not refuse a float.
   Also, `toggle_zoom` on a single tiled pane stores a zoom that the
   app does not show (`WindowView.zoomed` needs two panes), but
   `floatEdit` and `floatDropView` read the stored value: the Dock
   button of each float of that window is then disabled, with no
   visible cause. The Zoom-disabled unit stops the app's own route;
   ko_tui and `ko layout edit` can still store it.
   *Rule 3: a control that needs visible tiled targets is disabled
   while zoomed (the grip, Float Pane, Dock Pane; a zoomed window is
   no destination, by drag or by spring-load). A command that makes or
   resizes a tiled pane ends the zoom. One predicate, "more than one
   tiled pane and a stored zoom", serves each test.*

4. **The single tiled pane (B, D).** Float is disabled at 35%. Zoom
   will be disabled. The grip stays enabled but its drag does
   nothing. The new feature gives that grip a use (the last pane
   moved away closes its window), but only when the session has
   another window, and `ko_client`'s `take` refuses the last tiled
   pane of a window that still has floats.
   *Rule 4: a control is disabled, never hidden, exactly when it can
   do nothing. The grip of a sole tiled pane is enabled only when the
   session has another window and the pane's window has no float.*

5. **Option (B).** On a tiled grip, Option forces the pop out. On a
   float's band, Option permits the dock. Both read as "the other
   layer", but a tiled pane pops out without Option and a float never
   docks without it (user, 2026-11-13: no dock by accident). In the
   new drag, a pop out in the destination window is not possible: a
   `float` edit keeps the pane in its own ko window.
   *Rule 5: Option means "the other layer" in each pane drag. After a
   spring-load the pop out is not offered: no ghost, and a release
   outside the targets cancels.*

6. **The set of drop targets (B).** A tiled source has pane edges,
   the centre swap and the window edges. A float has pane edges only
   (designed so). The new design says "the pane-edge targets of a
   relayout inside one window", which does not say whether the swap
   and the window edges apply in the other window. `swap` and
   `dock_window` both work across windows in `ko_client`.
   *Rule 6: the source's layer decides the set, not the route. A
   tiled source has pane edges and window edges in each destination.
   The centre swap applies only inside the source's own window: in
   another window it would send the target pane to a window that is
   no longer shown.*

7. **The reach across windows (B).** A float docks into another Kido
   window that shows a ko window of its session. A tiled grip has
   targets only in its own Kido window. The new spring-load is for
   the tiled grip only ("Floats: unchanged").
   *Rule 7: the destinations are the ko windows of the pane's
   session, for both layers, through two routes: another Kido window
   that shows one, and the spring-load. The two missing halves (tiled
   grip into another Kido window; a float's Option drag on the
   sidebar) are follow-up units, not reasons to delay the feature.*

8. **Cancel (B).** A drag that commits on the drop (1-4, 6, 7, 14)
   cancels completely with Escape. A drag that streams (8, 9) keeps
   what it sent, and the divider has no Escape. A release on the
   docked sidebar or the tabs band is a pop out today, and the new
   design makes the sidebar a cancel zone. The floating sidebar card
   does not block the targets under it.
   *Rule 8: Escape, a second click, a release on the source and a
   release on chrome (the sidebar, docked or floating, and the tabs
   band) cancel each pane drag and restore the state at the press,
   the shown window included. A pop out needs a release over the
   pane area or outside the window. The streamed drags keep their
   rule, written down as the one exception.*

9. **Feedback (D).** Four marks exist: the 4pt bar, the tint (half
   window, whole target), the ghost outline, and the sidebar's
   insertion line. The new design adds the rows' outline and a chip.
   The tiled grip drag sets no cursor, but a float drag holds a
   closed hand and a sidebar drag shows "not allowed"; the new design
   needs "not allowed" on a refusing row.
   *Rule 9: one vocabulary. A line is "between" (pane edge, window
   order). A tint is "this region". An outline on rows is "into this
   window". A ghost or a chip is the dragged pane. Each pane drag
   holds the closed hand, and "not allowed" over a place that
   refuses.*

10. **Parity of mouse, key, menu and palette (B).**

    | Action | Button | Drag | Menu | Key | Palette |
    | --- | --- | --- | --- | --- | --- |
    | Split Right, Split Down | yes | no | yes | yes | yes |
    | Split Up | no | no | yes | none | no |
    | Split Left | no | no | no | user keybind | no |
    | Zoom, Float / Dock, Close | yes | float, dock | yes | yes | yes |
    | Resize tiled | no | yes | no | Ghostty default | no |
    | Equalize | no | no | no | Ghostty default | no |
    | Swap; dock at an edge | no | yes | no | no | no |
    | Move to another window | no | float only; new: grip | no | no | no |
    | Break into a new window | no | no | no | no | no |
    | Reorder windows | no | yes | no | no | no |
    | Move or resize a float | no | yes | no | no | no |

    *Rule 10: each relayout has a palette command, because the palette
    is the keyboard's route. The Shell menu holds those with a default
    key. A drag is never the only route.* The smallest set that closes
    the gaps: "Move Pane to Window…" (the session's windows and "New
    Window", which is `break_pane`), "Swap with Next / Previous
    Pane", "Equalize Panes", "Move Window Left / Right".

11. **Toolbar tooltips (D).** `IconButton` gives each button its label
    as a tooltip, and the toolbar clears only the Float button's,
    because `floats/NOTES.md` says that the other buttons have none.
    They have.
    *Rule 11: each toolbar button has a tooltip, or none has.*

12. **What a sidebar drag means (B, D).** A sidebar row is a pane,
    but a row drag moves the pane's whole window (the drag image is
    the block). With the new feature the sidebar is also the route of
    a pane to another window.
    *Rule 12: a drag that starts in the sidebar or on a tab changes
    the order of windows only. A drag that moves a pane starts only at
    the pane (the grip, the float's band). The line and the outline of
    rule 9 keep the two apart on the same rows.*

Found consistent: the 4pt start of the grip, the float move and the
tab drag; one edit per commit drag through `LayoutEditor`; the same
session as the limit of each move; a refused edit shows a card.

## 3. Notes for the new feature

- "The last pane moved away closes its window" is already `take` in
  `ko_client/src/edit.rs`. It refuses when the window has floats
  (rule 4).
- The gesture state is in the source's `WindowView`. The float's
  Option dock already draws its bar in another `WindowView`
  (`floatDropView`, "One drag engine" in `docs/design-app.md`); the
  spring-load can use the same handover.
- `docs/design-app.md` says "Sidebar drops are not supported" and "one
  tiled pane has no drop targets". Both sentences change.
- A grip release on the docked sidebar pops the pane out today. The
  feature must make the sidebar a cancel zone before it adds the
  spring-load (rule 8).

## 4. Questions for the user

1. After a grip dock or swap inside one window, should the dragged
   pane become the active pane (rule 1)? Recommendation: yes; each
   other route does it, and the new feature needs it.
2. Should each move to another ko window record one Back/Forward
   entry, the float's Option dock included, and a move inside one
   window none (rule 2)? Recommendation: yes.
3. Should the sidebar rows of a zoomed window refuse the drag, as a
   zoomed window refuses a float (rule 3)? Recommendation: yes; the
   alternative, to end the zoom on a hover, changes the layout before
   the drop and a cancel cannot restore it.
4. Should the app treat a stored zoom on a single tiled pane as "not
   zoomed" in each test (rule 3)? Recommendation: yes, in the unit
   that disables Zoom for a single pane.
5. When the sole tiled pane's window has floats, should the grip be
   disabled, or should the floats move with the pane (rule 4)?
   Recommendation: disabled; a move of the floats is a server change.
6. In the window that a spring-load shows, should the targets be the
   pane edges and the window edges, with no centre swap (rule 6)?
   Recommendation: yes.
7. Should Option after a spring-load do nothing (rule 5)?
   Recommendation: yes, until a `float` edit can name a window.
8. Should a release on the tabs band cancel now, before the tabs
   become spring-load targets (rule 8)? Recommendation: yes, so the
   later unit changes no behaviour that users know.
9. Which commands of rule 10 should the app get, and in which unit?
   Recommendation: "Move Pane to Window…" in the palette with this
   feature, because it is the keyboard's twin of the new drag; the
   others in one later unit.
10. Should a float's Option drag take the sidebar's spring-load, and
    a tiled grip the targets of another Kido window (rule 7)?
    Recommendation: yes for both, as follow-up units.
11. Should Escape restore a streamed float resize and a divider drag
    (rule 8)? Recommendation: no; keep the exception and write it in
    `docs/design-app.md`.
