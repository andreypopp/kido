# The flat sidebar and the band tabs

Kido.app's sidebar and window tabs take the Koa look that the user
chose with the designer on 2026-12-12. The design is
`app/design/sidebar/NOTES.md`, sections "The flat sidebar: six
choices", "The flat sidebar: parts" and "Window tabs in the Koa look",
with the mockups `flat.html`, `flat-decisions.html`, `flat-parts.html`,
`flat-align.html` and `tabs.html`. Today these files are only in
`~/Workspace/kido-design/app/design/sidebar` (uncommitted). The
top-level session copies them into `app/design/sidebar/` with unit 1.

The designer answered 25 questions of the planner on 2026-12-12; the
answers are part of the rules below and are marked (D). The designer
adds them to NOTES. The user decided nine more points on 2026-12-12;
they are marked (U), and "User decisions" lists them.

Not designed, and not in this plan: a fold animation, the drag image
and the insertion marker, the runtimes footer and the runtime suffix
of a row, the session menu panel, the command palette, iOS.

## Rules

T is `app.sidebar.font_size` (14), D is `app.sidebar.detail_font_size`.
"Code font" is the system monospaced font (SF Mono), tabular.

### Colours (D)

The sidebar, the tab strip and the session title take the theme's
colours, not the system's label colours, because the sidebar now has
the pane's background and stands beside a Koa page:

- paper: the terminal background, pure (not the 3% unfocused paper).
- ink: the terminal foreground. secondary: ink mixed 65% into paper.
  faint: 45%. strong: 30%. line: 18%.
- accent: palette colour 4. error: palette 1. running: palette 2.
  waiting: palette 3.
- band: accent mixed 12% into paper.
- The mix is per sRGB component (`NSColor.mixed(toward:amount:)` in
  `app/App/GhosttyRuntime.swift:22`).

### Surface (D)

- The sidebar's background is paper. The shade goes, and
  `app.sidebar.shade` goes with it.
- The sidebar has the terminal's light or dark appearance. The rule
  that derives an appearance from the shade's luminance goes.
- One edge line at the sidebar's right edge, as shipped: 28% in a light
  theme, 18% in a dark theme (`GhosttyRuntime.sidebarSeparator`).
- The docked sidebar's soft shadow over the panes goes.
- The docked sidebar's accent focus edge (`FocusEdge`) stays.
- The floating sidebar stays the shipped card: AppKit's inset and
  18 pt radius, its shadow, its hairline, its focus edge. Only its
  contents change.

### Rows

- Height: 2 pt, the title line (round(T × 1.36) = 19), 2 pt: 23 pt.
  A row with text on its second line adds a D + 4 line: 37 pt. One
  density (U). The rule that a row without second text is one
  line high is already shipped (`SidebarMetrics.height`); only the
  numbers change.
- Grid (D): 12 pt left pad; the number column, round(D × 1.4) = 14 pt,
  right-aligned; 6 pt; the title at x = 32. A record row has no number;
  its title is at 38 + (indent − 1) × T. The second line starts at its
  row's title x. The mark's right edge is 8 pt from the sidebar's edge.
  The clock ends 6 pt before the mark; the title keeps 8 pt before the
  clock.
- Type: title T regular on every row; no weight change for focus or
  selection (D). Second line D regular, secondary. Number, clock, `+N`
  and the fold mark: code font at D, faint. The number and the clock
  stand on the title's baseline; the mark's middle is on the middle of
  the title's capitals (`flat-align.html`, form A).
- No icon before a title.
- The focused row: the band over the whole row width, and a 3 pt
  accent bar at x = 0–3. No rounded shape.
- The keyboard selection: a 1 pt accent outline inside the row, edge
  to edge, no fill. On the focused row the band and the outline show
  together (D).
- The active window, when it shows more than one row: a 2 pt bar in
  strong at x = 0–2 along all its rows. A focused row's 3 pt accent
  bar covers it. A one-row active window has no bar. The active
  window's number is faint as the others (D).
- Windows are 6 pt apart. No dividers. In `current` mode the list
  starts 8 pt under the strip; in `all` mode at 0, because the first
  head has 10 pt above it (D).
- Marks: quiet a 6 pt faint dot; running (a job or a shell command)
  a 6 pt dot in running; waiting in waiting; error in error; done a
  check in running; lingering marks as shipped, in secondary.
- Working mark (D): a running agent (an agent pane, or a record of a
  promptable koa subagent or of an agent program: the set that
  `SidebarRow.Symbol.agent` marks today) shows three 3 pt faint dots,
  3 pt apart. They bounce 2 pt up, 1.1 s cycle, 180 ms stagger. With
  Reduce Motion they do not move. Folded clusters keep plain 6 pt
  dots: a working child is a running dot there.
- A row whose status is error has its title and its second line in
  error (D). This is `SidebarRow.Status.error` only; a lingering
  `endedFailed` row stays secondary (U).
- A quiet shell's `Terminal` title is secondary, as shipped.
- Fold marks: the text `›` (folded) and `⌄` (open), code font at D,
  faint, 6 pt after the title; the cluster 4 pt after the mark. The
  hit area is the shipped one (D).
- Hover: the pointer on a row's mark slot shows `×`, a 12 pt text
  glyph in ink, no fill, in the mark's place. The title does not
  change (D). A pending record close keeps the 50% rule.
- The runtime suffix after a title stays as shipped.

### Session heads (`all` mode)

- Height 34 pt with 10 pt above: the name at x = 12, T + 2 at weight
  600 on a 22 pt line, 8 pt under the head's top. Every session's name
  is ink (D).
- A remote session: the same 34 pt head, with no host line: its
  location's label names the host (U, decided after unit 2; built in
  unit 3).
- `+` at the right, 8 pt from the edge, code font at D, faint, always
  visible; ink under the pointer; no fill.
- Hover on a head of a session that is not this window's: `↗`, D + 1,
  ink, 10 pt before the head's marks. The shipped "shown in another
  window" mark stays, in the arrow's slot, faint (D).
- Folded: the fold mark `›` and the dots, right-aligned before `+`.
  An open head has no mark (D).
- After Local's sessions: the row "+ new session", 22 pt, D + 1,
  secondary, at x = 12. A click makes a session on Local (U).

### Locations (`all` mode)

- A connected location: 26 pt with 10 pt above it; a 1 pt line at its
  top, across the sidebar; the label at x = 12, code font at D, faint;
  no cloud; `+` always visible at the right.
- Reconnecting: the word `reconnecting` 8 pt after the name, faint,
  and the three dots in the place of `+`.
- Needs action: under the name, the reason in error and the word
  `Reconnect` in accent, underlined, 10 pt after it; D + 1 on a D + 6
  line (U); no `+`.
- A recent location: its name only, faint; ink under the pointer; `×`
  at its right under the pointer, which removes it with no question; a
  click on the name connects. The hover word "Connect" goes (D).
- A recent location that connects: the word `connecting` after the
  name and the three dots at the right. One that failed: as needs
  action (D).
- Every spinner of the sidebar becomes the three dots, also on a Local
  session head and on a location with no model yet (D).
- An outage: the sessions of the place are drawn at 50% opacity (65%
  in a dark theme), heads and rows, and stay clickable. This replaces
  the secondary ink and the 45% dots, also for Local (D).
- Context menus stay stock AppKit menus: connected: New Session,
  Disconnect (Reconnect, Disconnect in an outage); recent: Connect,
  Remove from Recent.

### The top strip and the session title

- `current` mode, docked: the session's name, 16 pt weight 600, with
  `⌄` after it; New Window `+` and the toggle at the strip's right, as
  shipped (D). A remote session: the name over the host line (10 pt
  code font, faint) (D).
- `all` mode, docked: no title and no `+`; only the toggle, at its
  shipped place (U).
- Sidebar closed or floating: the name, 16 pt 600, with `⌄`, then the
  toggle, then the tabs (D). A remote session has the same two lines.
- `⌄` replaces the up/down chevron everywhere (D).
- The session menu panel does not change (D).
- The toolbar's sizes stay fixed: they do not follow T and D.

### Tabs (form A)

- The strip has the height that the window gives it (52 pt today) and is paper. One 1 pt line in line colour at
  its foot, across the whole window width, also under the traffic
  lights and the name (D).
- A tab is a square cell of the strip's whole height. The active tab
  has the band and a 2 pt accent line at its foot. No rounded shape, no
  stroke, no gap.
- In a cell: 14 pt inset; the window's number, 10 pt code font, faint;
  6 pt; the name, 12 pt, secondary, left-aligned, cut at its end; a
  16 pt mark slot, 6 pt from the cell's end. The name is ink on the
  active tab and under the pointer.
- When the tab width is under 110 pt, no tab shows its number.
- Marks are the rows' glyphs (D): working dots, running dot, waiting
  dot, error dot, check. The shipped aggregation and the rule of which
  marks show in which sidebar mode stay. The pointer on the slot shows
  `×`, text, no fill.
- `+` is a faint text plus; ink under the pointer.
- The dragged tab: the same square cell, paper, a 1 pt strong edge,
  and in a light theme the Popup's shadow (0 8 24, 22% black); none in
  a dark theme (D).
- Widths, scrolling, drag and Command-1..9 stay as shipped. With the
  docked sidebar open there are no tabs, as shipped.
- The full-height cell is required (D). When AppKit cannot give it,
  the unit stops and asks the designer; it does not build a smaller
  cell.

## The model: what to extend, replace and delete

### `SidebarRow` (`app/Packages/SidebarFeed/Sources/SidebarFeed/Rows.swift`)

- `Status` (line 40) gets the case `working`, before `running`:
  `case error, waiting, working, running, done, quiet, endedFailed,
  endedClean`. It is the running state of an agent. Every match
  handles it:
  - `Status.folded` (42): `.working, .running: .running`.
  - `secondText` (114): `.working, .running: "working"`.
  - `Item.indicator` (306): `case .running: (isAgent ? .working :
    .running, "running")`.
  - the record rows (421): `.working(let r)` gives `.working` when
    `item.isKoa ? record.promptable : item.isAgent`, else `.running`.
  - `mergingTabStatus` is `min`: a window with a working agent and a
    running job shows the dots.
  - `accessibilitySuffix` (`app/App/WindowTabs.swift:358`):
    `.working, .running: " — running"`.
  - `drawStatusMark` (`app/App/SidebarRow.swift:5`): the three dots at
    rest.
  - the notifications, the close scope and the palette entries that
    match on `Status`: the implementer finds them with the compiler.
- `Symbol` and `symbol` (100–101), `Item.symbol` (197) and the
  `symbol:` arguments (400, 433) are deleted. `working` now carries
  the one fact that the look still needs.
- `Block` and `block` (97–98) are deleted. The loop at 447–451 sets
  `block[index].grouped = block.count > 1` for the active window:
  `public var grouped = false`, "a row of the active window that shows
  more than one row". The first, middle and last places have no reader
  left: the bar is a straight slice of each cell.

### Colours: `Chrome.Theme` (`app/App/Chrome.swift`)

One value holds the theme colours; `Chrome` stays the only file that
builds a colour (`app/scripts/lint.sh`):

    struct Theme: Equatable {
        let paper, ink, secondary, faint, strong, line, edge: NSColor
        let accent, band, error, running, waiting: NSColor
        let dark: Bool
        init(background: NSColor, foreground: NSColor, palette: [NSColor])
        func status(_ status: SidebarRow.Status) -> NSColor
    }

`GhosttyRuntime` gets `var chromeTheme: Chrome.Theme` beside
`webviewColors` (422); `sidebarSeparator` (455) moves into it as
`edge`. It travels as `SidebarMetrics` does: `Sidebar.updateAppearance`
(412) gives it to `list.theme` and `tabs.theme`; `SidebarView` passes
it to every live cell in one place, as `metrics.didSet` (83–104) does.
`WindowTabs.theme` (125) changes from the tuple `(background,
appearance)` to `(Chrome.Theme, NSAppearance?)`.

`drawStatusMark` takes the colours: `drawStatusMark(_ status:, at:,
flipped:, theme:, alpha:)`. Its callers: `SidebarCell`,
`SidebarChildren`, `WindowTabs`, `Palette.swift:192`. The palette
keeps its look (U): it passes the system status colours, which
`Chrome` keeps for it, and draws `working` as the running dot.

Deleted from `Chrome`: `windowSelection`, `tabPill`,
`sidebarOutageAlpha` (replaced by `Theme.outageAlpha`: 0.5, 0.65
dark), `sidebarStatus`, `sidebarIdleCircle`, `sessionName`.
`sidebarShadow` and `shadowMask` stay: the floating card's shadow
reads them.
`rowSelection`, `rowHover`, `closeHover` and `sessionMenuHover` stay
for the palette, the runtimes footer and the session menu.

### Metrics (`app/App/SidebarMetrics.swift`)

`SidebarMetrics` stays the one place of every sidebar length. It
loses `density`, `selected`, `section`, `top`/`bottom` as a function
of density, `sessionLocalFont`,
`sessionRemoteFont`, `sessionControlSize` and the glyph sizes of
deleted symbols, `locationCloud`, `locationNameGap`, `locationNameX`,
`locationHoverInset`, `locationConnectWidth`, `locationLineGap`. `radius`, `inset` and
`innerInset` stay: the runtimes footer reads them. It
gets `code: NSFont` (monospaced at D), `numberColumn`, `secondLine`
(D + 4), the head and location numbers of "Rules", and
`leading(_ row:)` by the new grid. `==` compares `title` and `detail`.

### Settings

`app.sidebar.shade` and `app.sidebar.density` are deleted on
both sides in one unit, and the default of `detail_font_size`
becomes 10 (U). An old file with a deleted key gets the plain
unknown-field error, as `window.sidebar_shade` does today
(docs/design-ko.md, "`app:`"). No migration.

- `ko_config/src/app.rs`: `SidebarShade` (112), the fields `density`
  and `shade` (254–257), `SidebarDensity` (268–275), the default of
  `SidebarDetailFontSize`, the JSON fixtures (324, 371), the range
  table (433) and `sidebar_sizes_and_density_are_checked` (540).
- `make schemas` regenerates `share/ko/config-schema.json`, and
  `make -C app ko-model` then regenerates
  `app/Packages/KoModel/Sources/KoModel/KoSchema.swift`.
- `GhosttyRuntime.sidebarShade` (39) is deleted.
- A schema change makes the release a coordinated one: Kido.app
  first (docs/release.md).

### Entries (`app/App/SidebarSessions.swift`)

`SidebarEntry` (57) gets `case newSession(UUID)` (the Local
connection) and `ID.newSession`. `SidebarContent.entries` (106) emits
it after Local's sessions. Every switch on `SidebarEntry` handles it:
in `SidebarView.swift` `metrics.didSet` (90), `height` (194), `gap`
(201), `menu(forRowAt:)` (418), `cellFrame` (544), `viewFor` (555),
and `Table.mouseDown` (636). It is never selected and takes no drag.
Its action is `locationAction(.create(connection))`, the dispatch that
a location's `+` already uses. `Sidebar.newSession` (313) and
`ToolbarControlsHost.Mode.allSessions` (71) are then deleted.

`SessionMenuRow.HostState` and `HeaderState` do not change: the new
words and dots are drawings of the existing cases.

### Dispatch sites that the look touches

- `SidebarCell.draw` (`SidebarRow.swift:309–381`): `row.block`,
  `row.focused || selected` (fill and font), `row.symbol`,
  `appearanceState == .outage`.
- `SidebarCell.rowGeometry` (179–223): the icon rect, the number rect,
  `metrics.leading`, the chevron rect.
- `SidebarView.gap` (201–214) and `contentRow` (535–540): the window
  gap 8, the location line under a header.
- `SidebarView.layout` (173–184) and `show` (229–230): the 10 pt
  content insets and the −20 table width exist only for the rounded
  fills; they go, and `cellFrame` (541–545) returns the row's rect.
  The runtimes footer keeps its own insets.
- `Sidebar.viewDidLayout` (498–592): the shadow, the list's layer
  colour, the item appearance at 578–580.
- `ToolbarSectionHost.Mode` (156) and `ToolbarControlsHost.Mode` (71).
- `WindowTabs.draw` (290–334), `label` (286), `mouseMoved` (46–53),
  `layout` (152–161), `HeaderBackground` (7–26).

## Units

Each unit is one manager's work. The four units land on the branch
`sidebar-flat`, which the top-level session pushes, and the branch
merges into `main` whole (U): the look is one design, and between the
units it is mixed (`all` mode after unit 1; the old title and tabs
until units 3 and 4). Each unit leaves the branch installable. Units
1 to 4 are in order; each depends on the one before. Each unit's
manager updates `docs/design-app.md` for its part. The first unit is a
normal unit; none is on the small track.

### Unit 1: the flat list

The surface, the settings, the colours, the metrics and the pane and
record rows. After it, `current` mode is whole.

Files and changes:

- `ko_config/src/app.rs`, `share/ko/config-schema.json`,
  `KoSchema.swift`: "Settings" above.
- `app/App/Chrome.swift`: `Chrome.Theme`; the deletions.
- `app/App/GhosttyRuntime.swift`: `chromeTheme`; delete `sidebarShade`
  and `sidebarSeparator`.
- `app/App/SidebarMetrics.swift`: "Metrics" above.
- `Rows.swift`: `Status.working`, `grouped`; delete `Symbol`, `Block`.
- `app/App/SidebarRow.swift`:
  - `drawStatusMark` with the theme and the `working` glyph.
  - a new `WorkingDots: NSView` (three layers, one
    `CAKeyframeAnimation` on `transform.translation.y`, values 0, −2,
    0 at 0, 0.3, 0.6 of 1.1 s, begin offsets 0, 0.18, 0.36). The cell
    shows it in the mark's place while `row.status == .working`, the
    close mark is hidden and motion is allowed; else the cell draws
    the dots at rest. `static var visualReduceMotion: Bool?` under
    the visual-test build condition, as `WindowTabs.visualReduceMotion` (78), so that a
    snapshot is still.
  - `SidebarCell.Geometry`: delete `icon`; the new grid; the number in
    the code font on the title's baseline.
  - `draw`: the band and the 3 pt bar for `row.focused`; the 2 pt bar
    for `row.grouped`; the 1 pt outline for `selected`; title regular;
    error ink for `.error`; the fold mark as text; no symbol.
  - `close`: an `ActionButton` with the title `×`, 12 pt, ink; the
    `.close` hover fill is not used. `IconButton.HoverStyle.close`
    stays for the tabs until unit 4.
  - `SidebarChildren`: the theme; `+N` in the code font, faint.
- `app/App/SidebarView.swift`: `theme`; the window gap 6; the list top
  (8 pt in `current` mode, 0 in `all`); delete the content insets, the
  scroller insets, the −20 width and the `locationHoverInset` branches
  of `cellFrame` and `positionInsertion`; `viewWillDraw`'s hairline
  stays for the floating card.
- `app/App/Sidebar.swift`: only the docked shadow goes.
  `SidebarShadow` (11–51) stays for the floating card: its `Shape`
  becomes one `card: NSRect`, and it is hidden when the sidebar is
  not floating; the native glass shadow stays cleared; the floating
  references do not change. `updateAppearance` (412–431) sets
  `listBackground = background`, `list.appearance` from
  `background.isDark`, the theme, and no shade.
- The outage look of pane rows (50% / 65% opacity) is in this unit,
  because it is in `SidebarCell`.
- Tests to update: `GhosttyConfTests.swift:242, 351, 478, 528`,
  `RuntimeSectionTests.swift:120–159` (the density loop becomes the
  large-size case only), `SidebarLingeringTests.swift:47, 54`,
  `VisualConfigFixture.swift:6, 23` (`sidebarShade` goes),
  `SidebarChildrenTests.swift:104`.

Tests that fail first:

- `ko_config`: a file with `sidebar: {shade: 5}` or `{density:
  compact}` is the unknown-field error; the default detail size is 10.
- `SidebarFeedTests/RowsTests.swift`: a running agent pane and a
  working record of a promptable subagent have `.working`; a running
  shell and a job record have `.running`; `.working.folded ==
  .running`; a tab of a window with an agent and a job is `.working`.
  The `block` expectations (179–275) become `grouped` expectations:
  true on every row of a multi-row active window, false on a one-row
  active window and on every other window. The `symbol` expectations
  (260–265, 334, 414) are deleted.
- KoTests, on a `SidebarCell` and a `SidebarView` (no window server):
  the row heights 23 and 37 at the defaults; the title x 32, 38 and
  52 for indent 0, 1 and 2; the number's and the clock's baseline
  equals the title's; the mark's right edge at width − 8; a large
  size (T 18, D 13) keeps the formulas.
- Visual, deleted with their rule: `ToolbarTests.testSidebarShade`
  (1104), `testSidebarContrast*`
  (1240–1242) and `SidebarChildrenTests.testWindowBlockLayers` (283).
  `testSidebarDefaultLight/Dark` stay and pin the pure background.
  `testSidebarShadowResize` (832) loses only its docked assertions.
  `PaneRenderingTests` 304–309 and 801–822 lose their `shade` keys.
- Visual, new states of the mockups, light and dark, in
  `SidebarChildrenTests` or a new `FlatSidebarTests`: `flat.html`
  "With a pane" (current-mode rows of it) and "Children open";
  `flat-parts.html` 1 B (keyboard selection), 2 (the `×` on a row's
  mark) and 3 A (the list of the current-session mode);
  `flat-align.html` A as a zoomed crop of one row.

Visual references that change: all of `SidebarChildrenTests`,
`SidebarNavigationTests`, `SidebarLingeringTests`,
`SidebarRecordCloseTests`, `RuntimeSectionTests`, `RuntimeTests`,
`NavigationHistoryTests`, `AllSessionsTests` (its rows; the heads
change again in unit 2); every reference with a docked sidebar in
`ToolbarTests`, `LayoutVisualTests`, `ClosingUXTests`, `NoticesTests`,
`PaletteTests`, `PaneRenderingTests`, `RuntimeWindowTests`,
`PairingTests`, `CopyModeTests`, `WebviewPaneTests` and
`SessionMenuTests`. This is most of the suite: the unit records the
whole visual stage once, at its end, and its manager reads the
sidebar crops of each class.

Docs: `docs/design-app.md` "Panes" (949–968: the shade and the
appearance), "Focus treatment" (1315–1318: the shared direction rule),
"Sidebar" (the row paragraphs: 28/42 pt, the weight, the icons, the
x = 20/42/62 grid, the 8 pt gap, the active-window block, the focus
fill, the indicators), "Sidebar metrics" (the density, the icon box,
the nesting step), "Folded children" (the chevron). `docs/design-ko.md`
1134–1139. README, if it names `shade` or `density`.

### Unit 2: session heads and locations

`all` mode. Files: `app/App/SessionHeaderCell.swift`,
`app/App/LocationCell.swift`, `app/App/SidebarSessions.swift`,
`app/App/SidebarView.swift`, `app/App/SidebarMetrics.swift`,
`app/App/Sidebar.swift` (the strip's `+`, when 3 is approved),
`app/App/WindowOwner.swift:564` (the `newSession` wiring).

- `SessionHeaderCell`: the name T + 2 at 600, ink; the host line in
  the code font; `+` and `↗` as text `ActionButton`s (`create`,
  `open`); `create` is hidden only in an outage; the fold mark and
  `children` right-aligned before `+`; `spinner` becomes `WorkingDots`;
  `reconnect` becomes the accent word under the name beside the
  reason; the 50% / 65% opacity in an outage (`alphaValue` of the
  cell); `mark` (`macwindow`) stays, in the arrow's slot, faint.
- `LocationCell`: delete `cloud`; the line moves to the top of the
  cell (`draw`, 93–106; `contentRect`, 115–118; `SidebarView.gap`,
  202–206, and `contentRow`, 538); the label in the code font; `+`
  always visible; the words `reconnecting` and `connecting` after the
  name; `WorkingDots` in the place of `spinner`; the reason and the
  `Reconnect` word; a recent row's hover is ink and `×`, whose action
  is `.removeRecent(host)`; delete the hover fill and the "Connect"
  title. A click on a recent row's name still calls `press()`.
- `SidebarEntry.newSession`: "Entries" above.
- Tests to update: `app/KoTests/AllSessionsTests.swift` (the header
  and location geometry at 9–339).

Tests that fail first:

- KoTests: a head's heights 34 and 48 and its 10 pt gap; a location's
  line is at its top and `contentRow` refuses a point on it; `+` of a
  ready head is visible without the pointer; a click on a recent
  row's `×` sends `.removeRecent` and never `.connect`; a click on its
  name sends `.connect`; `entries` puts `.newSession` after Local's
  last session and before the first location, also with Local folded
  and with no Local session; arrow keys skip it.
- Visual, new or re-recorded states in `AllSessionsTests`, light and
  dark: `flat.html` "With a pane" (folded heads, "+ new session") and
  "Remote locations"; `flat-parts.html` 2 (the head of "web" under
  the pointer), 5 (reconnecting, needs action, connected with a
  recent location), 6 A (the `×` of a recent location) and the two
  menus (`testLocationsConnectedMenu`, `testLocationsRecentMenu`
  check the items, not a picture).

Visual references that change: `AllSessionsTests` (all 30), and
`ToolbarTests` references of `all` mode when the strip's `+` goes.

Docs: `docs/design-app.md` "All sessions" (the cloud, the line under
the header, the hover `+`, the spinners, the dimmed outage, the
toolbar's `+`), and the head and location metrics that
"Sidebar metrics" points to.

### Unit 3: the session title

Files: `app/App/Sidebar.swift` (`SessionTitleButton` 317–391,
`ToolbarSectionHost` 155–233, `updateSessionTitle` 398–406, the item
at 630–652).

- The title is 16 pt at weight 600 in ink of the theme; the chevron
  is `chevron.down`, faint.
- A remote title: the name 16 pt 600 over the host line, 10 pt code
  font, faint. `RemoteCell` (320–350) and `drawRemoteIdentity`
  (382–390) take the new sizes. The two lines need 36 pt; the host is
  28 pt high (`toolbarButtonHeight`, 55). The implementer first
  checks that the 44 pt strip gives 36 pt to the item; when it does
  not, the unit asks the designer.
- The item's appearance (578–580) follows the terminal in every
  state; the branch goes.

Tests that fail first: `ToolbarTests.testSessionTitle`,
`testLongSessionTitle`, `testShortSessionTitleAfterIdentityChanges`
and `SessionMenuTests.testState8RemoteTitle`/`testState9LongRemoteTitle`
read the title's font and frames; they get the new numbers.
`ReorderTests.testRemoteTitleAndEmptyTitlebarHitRegions` keeps its
rule. Visual states: `flat-parts.html` 3 A (the strip of the
current-session mode, local and remote) and 7 B (closed; whole only
after unit 4).

Visual references that change: `ToolbarTests` and `SessionMenuTests`
references that show the title; every reference with a visible strip
changes again in unit 4. On the branch, unit 3 records only the
tests that read the title, and unit 4 records the strip once.

Docs: `docs/design-app.md` "Sidebar", the title paragraph (15 pt
bold, the up/down chevron, 13 over 10).

### Unit 4: the band tabs

Files: `app/App/WindowTabs.swift`, `app/App/Sidebar.swift` (the tabs
item 608–629, `ToolbarTabsHost` 235–238, `viewDidLayout`),
`app/App/WindowOwner.swift` (627–629 only if the band's colour needs
it), `app/App/IconButton.swift`.

- The strip backing. `HeaderBackground` (7–26) is today installed only
  in the full-screen toolbar window, and the main window's band is the
  window's own background (the unfocused paper). It becomes the
  strip's backing in both windows: it fills the band with paper to the
  right of the docked sidebar's edge, draws the 1 pt foot line across
  its width, and draws the active tab's band and 2 pt accent foot at
  the strip's full height, from the tab rects that `WindowTabs` gives
  it in the backing's coordinates. `WindowTabs`, in its 36 pt toolbar
  item, draws only text and marks. This is the planner's way to a
  full-height cell without a taller toolbar item; the implementer
  proves it first with one snapshot in a window and in full screen.
  When it fails, the unit stops and asks the designer (D).
- `draw` (290–334): no pill; the number (hidden under 110 pt of tab
  width), the name left-aligned from x + 14 (+ the number and 6 pt),
  the mark slot at `maxX − 6 − 16`; the name ink when active or under
  the pointer.
- `label` (286), `mouseMoved` (46–53), `layout` (152–161) and
  `hitTest` (166–174): the slot moves from the leading end (+9) to the
  trailing end; a new `hoveredTab` for the name's colour beside
  `hovered` (the slot).
- `closeButton` and `addWindow` (28–29): text `×` and `+`, no fill.
  `IconButton.HoverStyle.close` is deleted with its last caller;
  `Chrome.closeHover` stays, because the runtimes footer reads it.
- The dragged tab: paper, a 1 pt strong edge, the shadow in a light
  theme.
- A `.working` tab draws the dots at rest (U).
- Tests to update: `ReorderTests.testTabDragReflowsAndCommitsOnce`,
  `testTabReflowSlidesWhileTargetsStayExact` (label rects),
  `SidebarNavigationTests.testWindowTabs`,
  `ToolbarTests.testTabActivityMarks`, `testHeaderBackground`,
  `testLiveHeaderTheme`, `testHeaderShiftReload` (the band no longer
  follows `window.unfocused_shift`), `testToolbarHitRegions`.

Tests that fail first:

- With 6 tabs in 730 pt the tab is 121 pt and shows its number; with
  11 tabs it is 85 pt and no label rect leaves room for a number; all
  tabs change together.
- The pointer on the trailing slot shows the close button; on the
  old leading slot it does not.
- The backing's active rect equals the active tab's x range and the
  strip's whole height; the foot line spans the window with the
  sidebar closed and starts at the sidebar's edge when it floats.
- Visual states, light and dark: `tabs.html` "A, developed" (six
  tabs, eleven tabs, the pointer on a slot) and `flat-parts.html`
  7 B, in a window and in full screen.

Visual references that change: every reference with a closed or
floating sidebar: `ToolbarTests`, `SidebarNavigationTests`
(`testWindowTabs`, `testFloatingSidebar`), `AllSessionsTests`
`testState9SidebarClosed`, `LayoutVisualTests`, `PaneRenderingTests`,
`WebviewPaneTests`, `CopyModeTests`, `NoticesTests`,
`RuntimeWindowTests` where the strip shows.

Docs: `docs/design-app.md` "Sidebar": the titlebar-tabs paragraph
(`HeaderBackground`, the shifted band), the tabs paragraph (the fill,
the mark 15 pt from the leading edge, the 26 pt label inset, the
close fill, the 28 pt `+`); "Focus treatment" (the band uses the
shifted paper).

## User decisions

The user decided these on 2026-12-12, each as recommended:

1. The default of `detail_font_size` is 10.
2. One density, 23 / 37 pt; `app.sidebar.density` is deleted.
3. In `all` mode the row "+ new session" replaces the strip's `+`;
   the strip keeps only the toggle. The `⌘P` of the mockup is only a
   drawing.
4. That row makes the session on Local.
5. The command palette keeps its green dot and the system colours.
6. The working dots are at rest in tabs.
7. The error ink is only for a row with the error status.
8. The mockup's 11 pt texts (the reason line, "+ new session", `↗`)
   are D + 1.
9. The four units land on the branch `sidebar-flat` and merge whole.

No question is open.

Contradictions that the plan resolves, for the record:

- The notes ask for a 12 pt radius and no dark shadow on the floating
  card; the designer withdrew both: the shipped card stays.
- The mockup draws the edge line at 18% in light; the shipped 28% in
  light stays, by the user's earlier choice.
- The notes call the session menu "native"; the shipped menu is the
  app's own panel, and it does not change.
- The notes list "a row with an empty second line is one line high"
  as a change; `main` already has the rule.
- "Parts" says a location's `+` is "always there" and "All sessions"
  says it shows on hover; "Parts" wins.

Risks that a unit must prove first:

- Unit 4: the full-height tab cell through the strip backing, in a
  window and in the full-screen toolbar window.
- Unit 3: 36 pt for the remote title's two lines in the toolbar item.
- Unit 1: `NSSplitViewItem(sidebarWithViewController:)` still shows
  no glass at the pure background, docked and floating, in both
  appearances.
