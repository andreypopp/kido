# Session floats: one list of floats for each session

Status: design (2026-12-13). This plan covers the whole feature branch
`pane-moves`, merged whole after the closing demo: session floats
(sections 1 to 8), then the relayout rules of
`plans/relayout-review.md` (branch `relayout-review`) and the move of
a pane to another window by the sidebar and by the palette (section
4). The user delegated the open questions to the top-level session;
section 10 lists each decision with its reason.

User decision (2026-12-13): "there should be just a list of floats per
session, that is it". Today a float is a member of one ko window
(`Window.floats`), so a window cannot lose its last tiled pane while it
has floats, a float has a "window" that no user sees, and Kido.app
moves float hosts between its `WindowView`s. After this change a float
is a member of its session only. No window owns it, sizes it, clamps
it or closes it.

## 1. The model

1. **Membership.** An open session has `windows` and `floats`. A live
   pane is in exactly one place: a leaf of one window's tree, or one
   float of one session. A window is its tree: `Window::panes` and
   `Window::has` give tiled panes only.
2. **A session has a window.** This rule stays. A window has a tiled
   pane. This rule stays too: Float Pane on the last tiled pane of a
   window is refused, as today.
3. **Promotion.** When the last window of a session would go (its
   last tiled pane is removed, closed, or moved away) and the session
   has floats, the window stays, with its id and name, and its tree
   becomes the float with the lowest `z`. Today `remove_pane` does
   this for a window; now it is the rule of the session, in the
   server's removal and in the client core's `take`. Without floats
   the window goes, and a session without windows goes, as today.
4. **Geometry.** `x` and `y` are cells from the top left of the pane
   area of the window that a client shows, whichever window that is.
   `cols` and `rows` are the size of the float's pane. The server
   stores all four as given (`cols`, `rows` in `1..=Dim::MAX`) and
   clamps nothing against a window: no window is the float's room. A
   resize of a window never changes a float. A client that cannot
   show a float at its cells places it itself (section 5) and sends
   no edit for that.
5. **Size and pixels.** A float's pane has the float's `cols` and
   `rows`, always; a zoom never changes it. A tiled pane takes
   `cell_px` from its window. A float has no window, so `Float` has
   its own `cell_px`, written by the client that sizes the float, as
   a window's is written by its sizing client. The rejected
   alternative is to derive it from a window of the session: a
   hidden window keeps the cell size of its last sizing, so the
   value would be stale after a font change.
6. **A draft float states its geometry.** `DraftFloat.x`, `y`, `cols`
   and `rows` become required: the server has no room from which to
   compute a default. `z` stays optional (absent is the top). The
   default of Float Pane without geometry moves into the client core
   (`ko_client::edit::float`): half of the source window, rounded up,
   centred in it, with the window's `cell_px`. The server's `place`
   keeps only the `z` order; `FloatIn`, the border room of `extent`
   and the float half of `resize` go.
7. **Order.** `z` is dense, `0..n`, for each session. A raise is a
   `float` edit of `z`, as today.
8. **Focus.** `Window.focus` is a tiled pane of the window, always. A
   float is never a window's focus, and a session gets no focus
   field. A client's `Current` stays `(session, window, pane)`: the
   window is the ko window that the client shows, and the pane is a
   tiled pane of it or a float of the session. Consequences:
   - A focus on a float changes no document field and sends no
     `Focus` event; `Document::focus` refuses it by `Window::has`.
   - When a focused float goes, `Client::reconcile` finds the pane
     gone and selects the same window, whose `focus` is the tiled
     pane that was active before the float took the focus. The
     clients' own memory of that pane goes (section 5).
   - A selection of a session or a window alone lands on a tiled
     pane. An attach never starts on a float.
   - `settle` repairs only tiled focus; its "possibly another float"
     case goes.
9. **Selecting a float.** `Selection { pane: float, window? }` gives
   the session of the float and this window: the named window when it
   is in that session, else the client's current window when it is in
   that session, else the session's last window of the client's
   history, else its first window. `reconcile` passes the current
   window with the current pane, so a layout change never moves a
   client that has a float.
10. **Zoom.** `Window.zoom` names a tiled pane of the window.
    `Zoom` and `ToggleZoom` on a float are refused ("a float cannot
    zoom"). Floats show over a zoomed window, in every client: as
    today in Kido.app, and new in ko_tui (section 5).
11. **Window close.** `Remove::Window` takes the window's tiled panes
    and their descendants. A float goes with it only as a descendant
    (the parent cascade is unchanged, so koa's editor float still
    goes with its koa pane). Every other float stays in the session.
    On the last window, rule 3 applies (decision 2).
12. **Session close and restore.** `Remove::Session` takes the
    windows' panes, the floats and their descendants. The saved
    session carries `floats` (section 6).
13. **Back and Forward.** An entry stays a `(session, window, pane)`
    triple. For a float, the window is the one shown when the entry
    was recorded; the replay sends pane and window, and rule 9
    resolves a window that is gone. No type changes.
14. **Viewers.** The clients that show a float are those whose
    `Current.session` is the float's session (`State::viewers`,
    clipboard and media). For a tiled pane the test stays the window.

## 2. Types

`ko_wire/src/protocol.rs` (shapes; the code is the definition once it
exists):

```rust
pub struct Float {          // unchanged fields, plus:
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cell_px: Option<CellPixels>,
}
pub struct Window { /* as today, without `floats` */ }
pub struct OpenSession {
    pub id: SessionId, pub name: Name, pub vars: Vars,
    pub windows: Vec<Window>,
    pub floats: Vec<Float>,          // required, as Window.floats was
}
pub struct DraftFloat {
    pub pane: PaneRef,
    pub x: u16, pub y: u16, pub cols: Cells, pub rows: Cells,
    pub cell_px: Option<CellPixels>, // option field
    pub z: Option<u32>,              // option field
    pub border: bool, pub title: String,   // serde(default)
}
pub struct DraftWindow { /* without `floats` */ }
pub struct DraftSession { /* as today, plus */ #[serde(default)] pub floats: Vec<DraftFloat> }

// Where a pane is in its session.
pub enum Spot<'a> { Tiled(&'a Window), Float(&'a Float) }

impl OpenSession { pub fn panes(&self) -> Vec<PaneId>; pub fn has(&self, PaneId) -> bool;
                   pub fn pane_sizes(&self) -> Vec<(PaneId, frame::Size)>; }
impl Layout { pub fn locate(&self, PaneId) -> Option<(&OpenSession, Spot<'_>)>; }
```

`Layout::pane_sizes` and `Layout::panes` go through the session.
`DraftLayout::locate` returns the session index and an enum of the
same two cases with indices. `DraftWindow::holds` goes; its callers
use the tree. `ClosedSession` is unchanged.

`ko_client/src/edit.rs`:

```rust
Edit::Float { pane, x, y, cols, rows, cell_px, z, border, title }  // cell_px added, all optional
Edit::AddFloat { session: SessionId, new, x, y, cols, rows, cell_px }  // was `window`
```

`ko_client/src/model.rs`: `Item::Float { id }` is a new case of the
outline, after the windows of its session. `Model::locate` returns
`(SessionId, Option<WindowId>)`; absent means that the pane floats.
`Candidate.window` (protocol) and `ProgramFailure.window` become the
same option.

Not changed: `Placement` (a `POST /panes` pane is always a window),
`Selection`, `ClientEvent::Focus`, `Sizing`, the C functions and
structs of `ko_client.h`. The layout crosses the C ABI only as the
model's JSON, so `share/ko/client-model.json` and `KoSchema.swift`
carry the change.

## 3. Every place that dispatches on a window's floats

ko_wire:

| Place | Decision |
| --- | --- |
| `Window.floats`, `DraftWindow.floats` | delete; the list is the session's |
| `Window::panes`, `has`, `pane_sizes` | tiled only; the session's versions add the floats |
| `DraftWindow::holds`, `DraftLayout::locate` | replace by the tree test and the two-case result |
| `From<&Window>`, `From<&OpenSession>` for drafts | floats convert at the session |
| `Candidate.window` | option |
| schemas | `make schemas`: `share/ko/openapi.json`, `client-model.json`, `webview/ko-api.d.ts`, `KoSchema.swift` |

ko_server:

| Place | Decision |
| --- | --- |
| `layout.rs` `window()` | no float code; `zoom` must be in the tree |
| `normalize` | builds each session's floats through `Claims::pane`, so "in the layout twice" and "is in no window" (now "is not in the layout") still hold |
| `place`, `FloatIn`, `extent`'s border room | reduce to the `z` order (rule 6) |
| `resize` | tree and size only |
| `remove_pane` | a float leaves its session; the last tiled pane of a window: the window goes, except by rule 3 |
| `Document::remove` | `Window`: tiled panes; `Session`: `OpenSession::panes`; the cascade map reads `Layout::panes` |
| `Document::focus`, `settle` | rule 8 |
| `client.rs` `select`, `reconcile` | rule 9 |
| `state/media.rs` `viewers` | rule 14 |
| `state/prompt.rs` | order: own window (none for a float), the other windows, then the floats; `reachable` is `OpenSession::has` |
| `state/prompt.rs` implicit target | the scope is the panes shown with the caller: for a tiled caller its window's tiled panes and the session's floats; for a float caller every pane of the session; one agent, none or several as today |
| `state/pane_ops.rs` new-window anchor | a floating anchor gives no window: the new window goes to the end of the session |
| callers that need only the session (`mark_saved`, `runtime_ops`, `pane_ops:58`, the hello repair) | take `.0` of `locate` |
| `saved.rs` | section 6 |
| the sweep | unchanged: it reads pane rows, and the cascade is the document's |

ko_client:

| Place | Decision |
| --- | --- |
| `edit.rs` `take` | a float leaves `session.floats`; the refusal "the window keeps its floats on the last tiled pane" goes; rule 3 for the last window |
| `alone` | one leaf; floats do not count |
| `BreakPane` | a sole tiled pane is refused ("the pane is alone in the window"), floats or not: the result would be the same window; a float breaks into a new window at the end of its session |
| `dock`, `Unfloat` | a float docks beside any tiled target, also of another session |
| `float` | finds the float in its session; a new float follows rule 6; "the last tiled pane cannot float" stays |
| `Zoom`, `ToggleZoom` | rule 10 |
| `swap_refs`, `ResizeBy` on a float | walk the session's floats |
| `AddFloat` | by session |
| `model.rs` `outline`, `order`, `locate`, the `Failed` notice | section 2 |
| `layout.rs` edit targets, `ffi.rs` | follow the types; the header's comments name no window floats |

ko, ko_tui, koa, Kido.app: section 5. `ko layout` and `ko api` print
the document, so their output changes only through the types;
`ko/src/complete.rs` completes ids from windows and gets the floats'
pane ids from the session.

## 4. The moves that follow the floats

The second part of the branch is two app units, 5 and 6. Their source texts
stay the definition of the look and the rules: `plans/relayout-review.md`
(rules 1 to 12; every recommendation of its section 4 is accepted,
and question 5 is replaced by session floats) and
`~/Workspace/kido-design/app/design/pane-drag/NOTES.md` with its
mockups `sidebar-drop.html` and `move-palette.html`. The top-level
session copies the notes and mockups into `app/design/pane-drag/` on
the branch before unit 5 starts.

What session floats change in them: there is no floats rule, because
the core never refuses a move for floats (a last tiled pane leaves
its window as any pane does, and rule 3 covers a session's last
window). The reason for "no pop out after a spring-load" (a `float`
edit kept the pane in its ko window) is gone, but the rule stays as
the design drew it; a pop out there is a possible later unit.

The core needs nothing beyond unit 1: the drag and the palette send
`dock`, `dock_window` and `break_pane`, which exist.

### Unit 5: relayout consistency rules (app)

Scope: one rule each, by every route. No new gesture.

- Rule 1: after a relayout that moves a pane, the moved pane is the
  active pane; for a swap, the dragged pane. The grip's `dock`,
  `swap` and `dock_window` do not do it today.
- Rule 2: a relayout inside one ko window records no history entry;
  one that moves a tiled pane to another ko window records one, in
  the owner that shows the destination. A float has no ko window, so
  its dock records by effect: no entry when it docks into the window
  that its owner shows (the moved pane is selected automatically);
  one entry when the owner's shown window changes for the dock (D4)
  or when another Kido window receives the Option drop, and then in
  the receiving owner's history, through its `perform(.jump)`. The
  source owner's selection of the repaired focus records nothing.
  Never two entries for one relayout.
- Rule 3: one predicate, "more than one tiled pane and a stored
  zoom", serves each zoom test (`WindowView.zoomed`, `floatEdit`,
  `floatDropView`). While zoomed, the grip, Float Pane and Dock Pane
  are disabled and the window is no destination. The predicate
  exists (`effectiveZoom`) and already serves `floatEdit` and
  `floatDropView`; the unit checks that every other zoom test uses
  it. The test with a stored zoom on a single tiled pane is a guard,
  not a test that fails first.
- Rule 4: a control that can do nothing is disabled at 35%, never
  hidden. The grip of a sole tiled pane is enabled when the session
  has another window.
- Rule 8, the tiled grip drag (the drag with targets): Escape, a
  second click, a release on the source and a release on chrome (the
  sidebar, docked or floating, and the tabs band) cancel and restore
  the state at the press: the layout and the shown window. A pop out
  needs a release over the pane area or outside the window. The
  grip's press selects nothing, so a cancel restores no selection.
  The source cancels only for the plain grip: with Option held, the
  ghost shows and the release pops the pane out, also over the
  source (rule 5). On chrome the release cancels with or without
  Option. The mark on screen decides: a ghost is a pop out, a bar or
  a tint is a dock or a swap, neither is a cancel.
- Rule 8, a float's move (no targets): each release after 4pt of
  movement commits the move at the release point, also inside the
  float's frame at the press and over the sidebar or the tabs band,
  because a float is its own window. Only Escape or a second click
  cancels, and the float returns to its frame at the press. An
  Option drag with no target under the pointer is a move, not a
  cancel. The press selects the float at once, as a click, and a
  cancel keeps that selection.
- The streamed drags (a float's resize, a divider) keep what they
  sent; `docs/design-app.md` states this one exception.
- Rule 9, the cursor: each pane drag holds the closed hand from its
  4pt start; "not allowed" over a place where a release cancels.
- Rule 11: each toolbar button has its label as a tooltip.

Files: `App/WindowView.swift` (the drag engine: the drop's selection,
the cancel zones, the cursor), `App/WindowOwner.swift` (`perform`,
the history entry, `floatDropView`, the zoom predicate's uses),
`App/Ko/LayoutEditor.swift` (`floatEdit`, `floatState`, the one
predicate), `App/PaneChrome.swift` (the grip's disabled state, the
tooltip that line 260 clears), `App/SessionView.swift` (`dockFloat`).
Docs: `docs/design-app.md`, the drag section and "Navigation
history".

Tests that fail first:

- `KoTests/LayoutGestureTests`: after a grip dock and a grip swap,
  the dragged pane is the active pane (today the old active pane
  stays); a grip release on the sidebar and on the tabs band sends
  no edit (today: a `float` edit); the sole tiled pane's grip is
  enabled with a second window in the session and disabled without.
- `KoTests/WindowOwnerTests`: a float's Option dock into another ko
  window adds one history entry; Float Pane and Dock Pane inside one
  window add none (today they can).
- `KoTests/LayoutEditorTests`: with a stored zoom on a single tiled
  pane, `floatState` of a float is `.dock`, not `.cannotDock`.
- `KoTests/LayoutGestureTests`, the pair for rule 8: a float move
  released over the sidebar sends one `float` edit and the float
  keeps that frame; a tiled grip released there sends none.
- `VisualTests/ToolbarTests`: the Float button has a tooltip; the
  disabled grip at 35%.

### Unit 6: the sidebar route and "Move Pane to Window…" (app)

Scope, by the notes. One unit, because both routes end in the same
arrival (the destination window shown, the moved pane active, one
history entry) and share its code.

The drag, as the notes give it: over the sidebar the chip is the
pane's mark, to the drop, with no ghost after it. The rows of
another window of the pane's session take the outline and the 8%
fill, and 600 ms on them shows that window. There the targets are
the pane edges (the 4pt bar) and the window edges (the tint), with
no centre swap and no pop out. Refusing places are faint with "not
allowed", a zoomed window's rows too. A release on the sidebar or
the source, or Escape, cancels and shows the source window again. A
float is no source of this route.

The gesture state stays in the source's `WindowView`. The
destination's `WindowView` computes the target and draws the bar, by
the handover that the float's Option dock uses (`floatDropView`,
"One drag engine"). The spring-load is a change of the shown window
only (`WindowOwner.showWindow`), not a selection, so a cancel
restores it without a history entry. The timer is the app's own,
passed as a duration; a test shortens it and waits for the switch,
not for a time.

The palette, as the notes give it: the root row "Move Pane to
Window…" (absent while a float has the focus, while the window is
zoomed, and for the only tiled pane of the session's only window);
step 1, the session's other windows and "New Window" (`break_pane`);
step 2, the six places, "Right of NAME" first. NAME is the
destination window's `focus`, which rule 8 of section 1 makes its
last active tiled pane, so the palette needs no memory of its own.

Files: `App/WindowView.swift` (the grip drag's sidebar phase, the
chip, the destination's targets), `App/Sidebar.swift`,
`App/SidebarView.swift` and `App/SidebarRow.swift` (the hit test of
a window's rows, the outline and fill, the faint state),
`App/WindowOwner.swift` (the spring-load, the arrival),
`App/Palette.swift`, `App/PaletteEntries.swift` and
`App/Commands.swift` (the row, the two steps, its `CommandScope`),
`App/Ko/LayoutEditor.swift` (the three edits from one "move"
value). Docs: `docs/design-app.md` loses "Sidebar drops are not
supported" and "one tiled pane has no drop targets", and gets the
route and the palette command; `app/design/pane-drag/` holds the
notes and mockups.

Tests that fail first:

- `KoTests/LayoutGestureTests`: a grip drag held on the rows of
  another window of the session shows that window (today nothing
  happens); a drop on a pane edge there sends `dock` with that
  target, a drop on a window edge `dock_window`; afterwards the
  pane is active and history has one entry; a release on a row
  sends no edit and shows the source window again; the rows of
  another session and of a zoomed window start no switch; the last
  tiled pane of a window moves, and its window is gone from the
  layout.
- `KoTests/PaletteSessionTests`: the row's presence in the four
  cases above; step 1's rows and order; Return, Return sends `dock`
  to the right of the destination's `focus`; "New Window" sends
  `break_pane`; "Right edge" sends `dock_window`; a zoomed row does
  nothing.
- `VisualTests`: one snapshot test for each state of
  `sidebar-drop.html` (the outline on a window's rows, the faint
  refusing rows, the chip, the destination with the bar, with the
  tint) in `SidebarNavigationTests` or a new class, and for each
  state of `move-palette.html` (the root row, step 1 with a zoomed
  row and "New Window", step 2) in `PaletteTests`. The manager
  compares each image with the mockup's state.

Not in this branch: the review's follow-ups (tabs as spring-load
targets, a tiled grip into another Kido window, a float's Option
drag on the sidebar, the other palette commands of rule 10).

## 5. Clients

**ko_tui.** The client draws the floats of the shown session over the
shown window, whichever window of the session that is, in `z` order
after the tree (`geometry.rs`, which takes the session's floats beside
the window). The pane area is the shown window's cols and rows, not
the terminal's size. A float's box is its content, plus one cell on
each side when it has a border. A box that does not fit the area is
moved into it by the least distance; one that is larger starts at 0
on that axis and its content is cut at the right or the bottom, with
the border on all four sides (decision 3). The draw sends no edit.
The floats are drawn over a zoomed window too, where ko_tui hides
them today: a float cannot be the zoomed pane any more, and a hidden
float could be the client's active pane. The planner checks that
the renderer draws a frame larger than its rectangle; pane resizes
already race with frames. The pane cycle is the window's tiled panes,
then the session's floats in `z` order, lowest first. `C-a ;` (the
last pane) may name a pane tiled in the shown window or a float of
its session. `C-a *` on a float docks to the right of
the shown window's `focus`; the fallback to `last.panes` goes. `C-a
*` on a tiled pane sends `Edit::Float` without geometry, and the core
places it (rule 6). A float is never a neighbour, as today.

**Kido.app.** The app already shows each float as its own native
window, on screen across tab and session switches. The change removes
the window membership below that:

- One float layer for each ko session, owned by `SessionView`: a
  `WindowView` whose content is the session's floats
  (`WindowView.Content`: a window or a session's floats, in place of
  the optional `windowID`). It is what a hidden `WindowView` with
  floats is today, so the hosts, the float gestures and the
  remembered docked geometry stay in their code. A window's
  `WindowView` has tiled panes only. A pane that changes between
  tiled and floating moves its pane view and chrome between the two
  views; the remembered geometry stays in the layer. Deleted: the
  host moves between WindowViews at a dock (`takeFloatHosts(for:)`),
  `hasFloatState` and `hasFloats` in the eviction rule, and the
  float half of the hidden window's reconcile. The adoption between
  Kido windows (`WindowOwner.reconcileFloats`) stays, layer to
  layer.
- Position: a float with the layout's position follows its cells in
  the client's own viewport: the cell grid that the pane area's
  bounds and the cell size give, never the cols and rows of a ko
  window. So a tab switch to a window of another size moves no float.
  The server never clamps, so every change of the layout's `x` or `y`
  is another client's move and releases a local frame; the stored
  room of `releaseMovedFloats` goes. A resize of the pane area
  writes nothing: a float with a local frame keeps its screen origin
  (the screen rule `constrainFloats` still runs), and its size stays
  the layout's. The earlier "it may shrink" was the server's clamp
  into the ko window and is void, so a float can be larger than a
  shrunk pane area. What the app sends for a move or a resize
  gesture stays clamped, into the client's viewport in place of the
  window's room. A change of the cell size sends a `float` edit with
  the new `cell_px`.
- Focus: a window's `focus` is its last active tiled pane (rule 8),
  so the per-window "tiled pane that was active last"
  (`WindowOwner.lastTiled`) goes. `WindowOwner.shownWindow` stays: a
  focus route that lands on a float of another session must not
  switch the main window, and after a dock into another Kido window
  the client's selection still follows the pane. Dock Pane docks
  beside the `focus` of the window that the main window shows when
  it shows the float's session, else of that session's last shown
  window, which it shows first (D4).
- Option drag: the target is a tiled pane of any main window that
  shows the float's session. `floatDropView` loses nothing but the
  wording.
- `SidebarFeed`: `Item.Placement` becomes `tiled(WindowID)` or
  `floating`, in place of a window and a flag. A tab's aggregate, a
  window's close scope and its alert count tiled panes only; the
  session's aggregate and close scope include the floats.
- The title, the palette detail and the marks: section 10, D1 to D3.

**koa.** `koa/koa-float.ts` reads and writes `session.floats`.
`floatRect` centres the float over the parent: the parent's tiled
rectangle in its window, or the parent float's own rectangle. A
tiled parent keeps today's rule, with koa's own fit to the window.
Over a floating parent the size is the larger of the minimum and 80%
of the parent on each axis, centred in the parent's rectangle, with
no border inset and no clamp against a window; when either dimension
of the parent is under the minimum, the float has the minimum size
(60 by 16) at the parent's origin. The new float
takes the `cell_px` of the parent's window or float. The watch for
the float's end reads the session's list. `koa/testdata/fake_ko` and
`koa/visual/driver.ts` follow. In the terminal client the editor
float now shows over every window of its session (decision 4).

`koa/agents.ts` and `koa/koa-agent.ts` read a pane's `window` as a
required string (the agent list's `where`); a floating agent pane
has none, so unit 4 makes it absent there.

**kodiff** (unit 1). `kodiff/agents.ts` labels each prompt candidate "this" or
"other" by the caller's window, and kodiff often runs as a float. The
label follows the server's implicit prompt scope (section 3), one
rule in both places: a candidate is "this" when it is shown with the
caller. For a tiled caller: a candidate tiled in the caller's window,
or a floating one (`Candidate.window` absent). For a floating caller:
every candidate of its session. `kodiff/testdata/ko.ts` puts floats
on the session. `nearest` (the parent) is unchanged.

Release: the schemas change, so Kido.app, ko, koa, kodiff and kow ship
together (`/release`). An older koa cannot open its floats on the
new server until it is upgraded.

## 6. Saved sessions

`Saved.session` is the `OpenSession`, so the file gets `floats` with
no code in `saved.rs` beyond the pane walk (`OpenSession::panes` in
place of the windows' panes). A float with a `parent` is not saved,
as every child pane. The projection removes unsaved panes through the
document, so rule 3 applies there: a session whose only saved pane is
a float is saved as one window with that pane.

**A file from an older ko is dropped.** It has no `floats` in the
session, the decode fails, and the start sets the file aside as
`layout.bad` with a log line (docs/design-ko.md, "Saved sessions").
There is no migration code and no default on `OpenSession.floats`.
Cost: at the first start after the upgrade every closed session is
gone from the list; its file stays on disk. Because `Float` keeps its
shape, the release notes give one command for a user who wants them
back, run while the server is stopped:

    jq '.session.floats = [.session.windows[].floats[]]
        | del(.session.windows[].floats)' layout.bad > layout.json

This is decision 5.

## 7. Docs

Each manager writes the docs of its unit: `docs/protocol.md`
(section 7: the document, a new pane as "a leaf or a float of a
session", a child floats in its session; section 3: selecting a
float); `docs/design-ko.md` (the document, saved sessions, the
terminal client: floats over every window, the cut, the cycle, "the
client core places a float with no geometry"); `docs/design.md`
("Window lifecycle") and the sweep text of `AGENTS.md`, checked in
wording; `docs/design-app.md` ("Float windows", the drag section,
"Sidebar rows of floats", the palette, the close scope);
`docs/design-koa.md` (the editor and path floats);
`plans/webview-panes.md` (its `AddFloat` names a session);
`README.md` (`C-a *`). The design agent updates
`app/design/floats/NOTES.md` with its answers.

## 8. Tests that must fail first

Each fails on `main` for the stated reason.

- `ko_server/src/layout.rs`: a window's removal keeps a session float
  and takes a float that is a child of a removed pane; the removal of
  the last tiled pane of the last window promotes the lowest float
  and keeps the window id; `resize_window` leaves every float equal;
  a float larger than every window keeps its size; a `zoom` on a
  float is invalid; one pane as a leaf and as a session float is "in
  the layout twice". The property test's invariant becomes: each
  pane in one place, `z` dense for each session, no clamp. The tests
  `floats_are_clamped_into_the_window_and_ordered_by_z` and
  `a_bordered_float_and_its_border_fit_in_the_window` are deleted,
  the order half kept.
- `ko_server/src/client.rs`: selecting a float keeps the current
  window; a float in another session selects that session's last
  window; after the float goes, the client is on the window's
  `focus`; a focus on a float leaves every `Window.focus`.
- `ko_wire`: a draft float without `cols` does not decode; an
  `OpenSession` without `floats` does not decode.
- `ko_client/src/edit.rs`: `Dock` and `DockWindow` of the last tiled
  pane of a window succeed while the session has floats and another
  window, and the source window goes (today: "the window keeps its
  floats on the last tiled pane"); the same on the session's last
  window, toward another session, promotes; `BreakPane` of a float
  appends a window to its session; `Float` without
  geometry gives half of the source window with its `cell_px`;
  `AddFloat` by session; `ToggleZoom` on a float is refused. The
  generators of the property tests put floats on the session
  (the `|` notation moves from the window text to the session).
- `ko_server/src/saved.rs`: a session with a float decodes to the
  same value; a file of the old shape becomes `layout.bad`.
- `ko_e2e`: `layout.rs`: `ko layout` shows `floats` in the session; a
  window `DELETE` keeps the float, and its pane lives; `client.rs`
  and `clients.rs`: a client on a float stays on its window through a
  window switch of another client. One server for the cases.
- `ko_tui/src/geometry.rs`: the same float is in the geometry of two
  windows of the session; a float past the edge moves in; a larger
  one is cut.
- Kido.app (`KoTests/FloatWindowTests`, `WindowOwnerTests`,
  `LayoutGestureTests`): closing the ko window that showed a float
  keeps the float window; Dock Pane docks into the shown window; a
  tab's aggregate ignores a float; a pane docked into another window
  keeps its remembered frame with no host move. Visual: the float
  title (D1), recorded once at the end of the feature.
- koa (`koa-editor.test.ts`, `koa-program-editor.test.ts`,
  `koa-dom.test.ts`): `placeFloat` writes the session's list; the
  rectangle over a tiled and over a floating parent.

## 9. Units

All on `pane-moves`. The wire change breaks every consumer at once,
so the branch is not whole between unit 1 and the end of units 2 to
4; nothing merges into `main` before the closing demo. The feature
planner (this author) advises every unit.

1. **core**: `ko_wire`, `ko_server`, `ko_client`, `ko`, the schemas,
   `ko_e2e`, `kodiff` (section 5), and the least change of `ko_tui` and
   `koa/testdata/fake_ko` that compiles and draws the session's
   floats. Checks: the Rust stages, e2e and kodiff's own checks
   (`docs/design-kodiff.md`). The app and koa stages
   are red by design after `make schemas`; the manager says so.
2. **tui**: section 5's terminal client rules (the place and the cut,
   the cycle, the dock target) and its docs. Small track.
3. **app floats**: Kido.app's part of section 5. Its own worktree.
4. **koa**: a koa unit (`docs/dev-koa.md`), only `koa/`.
5. **relayout consistency rules** and 6. **the sidebar route and
   "Move Pane to Window…"**: section 4. Each in the app's worktree.

Units 2, 3 and 4 start after unit 1 and run in parallel. Units 3, 5
and 6 run in this order, because each changes `WindowView`'s drag
engine. No unit records snapshots. The closing: one full `make
verify`, one full visual stage with the recording, and the closing
demo: floats through a window close and a last-window close, a koa
editor float, `ko attach` on the same session, a pane dragged
through the sidebar, and "Move Pane to Window…". Then the merge and
the coordinated release.

## 10. Decisions (delegated)

The user delegated these (2026-12-13). Each has its reason, for the
top-level session's review.

1. **Floats of a session that no Kido window shows stay on screen**,
   as today. The feature changes the model, not the visibility, and
   a float is the user's own window. To hide them with their session
   is a separate, small unit if the user asks.
2. **Close Window on the last window of a session with floats
   promotes** (rule 3): the window's panes close, and the lowest
   float becomes the window's one pane. One rule with no special
   case; nothing closes that the user did not name; it is what a
   window does today when its last tiled pane goes. Close Session is
   the command that closes the floats.
3. **ko_tui moves a float into its terminal and cuts one that is
   larger; it sends no edit.** A display never writes the document.
   The alternative, a fit edit from the terminal client, lets a
   small terminal shrink the floats of a Kido window on the same
   server, which is the coupling that this feature removes. The user
   resizes a float with the resize keys.
4. **ko_tui shows a session's floats over every window of the
   session**, koa's editor float included. It is the decision's
   meaning. To hide a child float with its parent's window would
   bring window membership back through the parent edge.
5. **A saved session of an older ko is dropped** (`layout.bad`), with
   the `jq` line in the release notes (section 6). A lift in the
   decoder is migration code, which AGENTS.md forbids, and the file
   stays on disk for the user who wants it.
6. **A selection never restores a float's focus** (rule 8): an
   attach, a session switch and a window switch land on a tiled
   pane. A stored focus on a float needs a focus field on the
   session and a second repair rule, for a small gain: the float is
   one click, Cmd-` or one palette row away.
7. **The promoted float is the lowest** (`z` 0), as `remove_pane`
   takes it today. The top float is often a helper that the user
   wants to keep floating.
8. **`plans/relayout-review.md`, section 4**: 1 yes, 2 yes, 3 yes, 4
   yes, 5 replaced by session floats, 6 yes, 7 yes (the design keeps
   "no pop out after a spring-load"), 8 yes, 9 "Move Pane to Window…"
   with this branch and the other commands later, 10 yes as
   follow-ups outside this branch, 11 no, with the exception written
   in `docs/design-app.md`.

Look answers of `@kido-app-design` (2026-12-13; the designer's, not
the user's):

- **D1. The float's window title** is "<pane title> — <session>",
  and for a remote session "<pane title> — <hostTitle> / <session>":
  the part after the dash is the main window's title string for that
  session, so the two windows read the same in the Dock menu and
  Mission Control.
- **D2. A float's status marks.** No tab shows them. The session's
  aggregate includes them: the session menu, a folded session
  head's dots, the notifications and the Dock badge, as today. No
  other mark: the float is a window on the screen.
- **D3. The palette detail of a float** is its session only, in the
  form of a session row's place ("LOCATION › NAME").
- **D4. Dock Pane from a float.** While the main window shows the
  float's session, the float docks into the window shown now, at
  the right of its last active tiled pane (`Window.focus`). Else
  the main window first shows that session at its last shown
  window. The Option drag's target is unchanged: the pane under the
  pointer.
- **D5. The close alert on a session's last window with floats** has
  no other text: it names the window's tiled panes, and the float is
  not closed. The promoted float becomes an ordinary tiled pane (its
  float chrome goes, its tab and sidebar row appear), with no notice
  card.
- **D6.** Decision 1 has no objection from the look side.
- **The sole tiled pane's grip** is enabled when the session has
  another window, else disabled at 35% (`pane-drag/NOTES.md`).
