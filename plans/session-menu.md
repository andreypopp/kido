# The session menu with remote hosts

Status: design, not started. Base: `origin/main` 1936b8c23.

Input: `app/design/sidebar/NOTES.md`, "The session menu with remote
hosts", and the mockup `app/design/sidebar/sessions-menu.html` (nine
states). The user approved that section for planning on 2026-12-05.
This plan gives the ownership model that the menu needs, the code
that it changes, the units and the risks. Section 8 holds every
question that the user has not decided; no unit after unit 2 starts
before its questions have answers.

Line numbers are those of the base commit.

## 1. What the user decided

- The title's menu lists the sessions of every place, in groups:
  Local, then each connected host under its resolved `user@host`.
- A recent host that is not connected is one row. A click connects
  it in place: the menu stays open, and the host becomes a group.
- Connect to Remote Host… is the last row of that group. Rename
  Session… and Close Session are the last rows of the menu.
- A click on a session switches this window to it and never opens a
  window. If another window already shows the session, that window
  comes to the front and this window does not change.
- A button on each session row opens the session in a new window.
  The mockup's state 3 keeps that button on a session that another
  window shows, so two windows can show one session.
- The + on a group header is New Session in that place. It is the
  only New Session control of the menu. Command-N makes a session
  where this window's session is.
- The remote icon is the stock `cloud` symbol.
- A remote session's title has two lines, the session over the
  resolved `user@host`. The host label before the tabs goes away.
- The menu is the app's own panel, not an `NSMenu`.
- Therefore a window is not one host's window, and a connection
  belongs to the app. This replaces "Each request creates a new
  native window" and "Each remote window has its own `SSH`" in
  docs/design-app.md, "Remote hosts".

## 2. The model today

One type, `WindowOwner` (`app/App/WindowOwner.swift`), is the window,
the transport and the client at once:

- **The host.** `let host: Host` (line 125) is immutable. About 60
  places in `app/App/` branch on `owner.host`.
- **The transport.** The owner has its own `SSH` (`ssh`, `drain`,
  `recovering`; `connectRemote` 736, `masterLost` 768), its own TLS
  identity load and probe (`connectTLS` 691) and its own local start
  (`connect` 667, `startServer` 618). Two windows to one SSH host
  have two masters and two forwards (`app/App/SSH.swift`: one
  `/tmp/ka-<12>` directory for each `SSH`).
- **The link state.** `private enum Link` (373): `down`, `refused`,
  `security`, `starting`, `mismatch`, `changed`, `connected(KoClient)`.
  It mixes facts of the server (mismatch, refusal, identity) with a
  fact of the window (its client).
- **The client.** One `KoClient` for each owner (`dial` 1160), with
  the owner id as the hello's name. `invalidate` (2075) advances the
  generation and closes the client, the `SSH`, the `SessionView`,
  the editor, the uploads and the prepared sheet together.
- **The sheets.** The mismatch sheet (`protocolMismatch` 876), the
  TLS identity and certificate sheets (`securityFailed` 719), the
  clipboard and upload questions (934, 983) and the close
  confirmation are sheets of the owner's window (`prepareAlert`).
  The refusal (`refused` 911) and every outage are the window's
  banner. A local restart tells the other local windows through the
  notification `localServerRestarted` (304).
- **The app.** `AppDelegate.owners` (`app/App/AppDelegate.swift:12`)
  is the only list. `WindowRoutes` (`app/App/RemoteIntent.swift`)
  maps every request (launch, reopen, URL, App Intent, palette,
  Connect to Local Host, notification click) to
  `AppDelegate.open(host)`, which makes one window for one host.
  `PathMonitor` gets each owner's connected client.
- **By host.** `Notifier` (`app/App/Notifications.swift`) groups
  the owners by `host` for attendance, the seen record and the
  notification entries. `WindowFrames` (`app/App/WindowFrame.swift`)
  keys a frame by host. `PromptDraft.Key` holds the host.
  `AppDelegate.pendingJumps` (38) is keyed by host. The palette's
  root lists each recent host "that has no open Kido window"
  (`paletteEntries`, `app/App/PaletteEntries.swift`).
- **By server instance.** `WindowOwner.reconcileFloats` (195) elects
  one owner for the floats of each server instance;
  `floatDropView` (213) accepts only an owner of the same instance
  and session.
- **The title.** `Sidebar.sessionTitle` and `Sidebar.showSessions`
  (`app/App/Sidebar.swift:132`, 146) pop up `SessionMenus.picker`
  (`app/App/SessionMenus.swift`). `WindowTabs.hostLabel`
  (`app/App/WindowTabs.swift:141`) draws the `user@host` label
  before the tabs.

Three facts of the code limit the design:

1. **A client is one selection.** The server keeps the session,
   window, pane, sizing and focus of each `/client` connection, and
   "a client selects only over its own connection" (docs/protocol.md,
   section 3). So each window keeps its own `KoClient`; two windows
   on one host cannot share a client.
2. **A client can attach without a window.** A hello with no
   viewport has `sizes_windows` false (`KoClient.connect`,
   `app/Packages/KoClientKit/Sources/KoClientKit/KoClient.swift:224`;
   `ko_hello` in `ko_client/include/ko_client.h`). Such a client
   gets the layout and the model and sizes nothing.
3. **SSH never prompts.** `SSH.options` has `BatchMode=yes` and
   `StrictHostKeyChecking=yes`. A password or host-key request is a
   terminal failure with the text "Establish host trust and unlock
   authentication in Terminal, then Reconnect" (`app/App/Child.swift`).
   So the designer's open item "where SSH's interactive prompts
   appear" covers only the mismatch sheet and the TLS identity and
   certificate sheets.

## 3. The new model

Two types replace the one.

**`Connection`: one for each `Host`, owned by the app.** A registry
in `AppDelegate` (a new file, `app/App/Connection.swift`) holds at
most one `Connection` for each host. A connection owns:

- The transport: the `SSH` with its `Drain` and its recovery loop,
  or the TLS identity and probe, or the local `KoServer.launch`. One
  master and one forward serve every window of an SSH host.
- The endpoint that a client dials, and the resolved identity
  (`user@host`, or the TLS server's name).
- The state of the server as the transport sees it. It is one enum
  with the cases that `Link` has today without the client:
  connecting, up (with the endpoint), down (with a `RemoteFailure`
  or a text, and whether a recovery runs), mismatch, refused,
  security, changed. Its texts stay where they are
  (`RemoteFailure.banner`, `mismatchAlert`, `securityAlert`).
- Its own `KoClient`, the **directory client**: a hello with no
  viewport, never focused, which sends no selection, no size, no
  seen record and no edit. Its model is the one source of the
  host's session list for every menu. It also answers the
  transport's events once for the host: `KO_ERR_NO_SERVER` starts
  the server (local or `SSH.ensure`), `KO_ERR_SILENT` stops the
  master, a mismatch, a refusal and a TLS failure set the state.
- The permissions "for this connection" (`clipboardPermission`,
  `uploadPermission`). They clear when the connection dials again,
  as `invalidate` clears them today.
- Its registration with `PathMonitor`.

A connection has no window, no view and no sheet. It reports a
state change to the app, which tells the windows that show it and
the open menu.

**`WindowOwner`: a window that shows one session of one
connection.** It keeps the window, the sidebar, the banner, the
notices and everything of one attachment: its own `KoClient`
(dialled at the connection's endpoint), the `LayoutEditor`, the
received model, the `SessionView`, the navigation phase, the
history, the reorder state and the uploads. `host` becomes the host
of its current connection and can change. A switch to a session of
another place is: `invalidate` the attachment (as today, without the
transport), take the other connection, dial, and select the session
after the first model, where `receive` selects the first session
today (`selectedFirst`). The banner hides only when the model has
the session (`ready`), so no other session shows in between.

The window's banner comes from the connection's state and the
window's own welcome. Reconnect, Start and Restart Server act on the
connection, so every window of the host follows.

The C ABI, the protocol and the server do not change. `ko_client`
stays as it is; the iOS client is not affected.

### 3.1 Each dispatch site

| Site | Today | Change |
| --- | --- | --- |
| `WindowOwner.host` (125) | immutable | the current connection's host; every `host ==` reads it |
| `Link` (373) | server state and client | server state moves to `Connection`; the owner keeps "no client" or its client |
| `connect`, `connectTLS`, `connectRemote`, `masterLost`, `startServer`, `restartServer` | owner | move to `Connection` |
| `handle(.failed)` (1287) | owner starts the server, stops the master | owner shows its banner; the connection's client acts |
| `protocolMismatch`, `securityFailed`, `refused` | owner sets `link`, opens a sheet | connection sets its state; the sheet's window follows question Q2 |
| `localServerRestarted` (304) | notification between local owners | deleted: one connection restarts and its windows dial again |
| `invalidate` (2075) | closes client and transport | closes the attachment only |
| `windowWillClose` (2119) | ends the transport | releases the connection (Q1 gives its lifetime) |
| `AppDelegate.open` (168), `WindowRoutes` | one window for each request | routes to "show a session of a host" (section 4, Q5) |
| `AppDelegate.route` (206), `pendingJumps` | owner of the target's host, else a new window | the windows that show the host, else Q5 |
| `AppDelegate.newSession` (483) | key owner, else a Local owner | unchanged for Command-N; the header's + names its connection |
| `paletteEntries` | recent hosts with no window | recent hosts that are not connected |
| `PaletteEntry.panes` | the anchor's panes | unchanged; Q4 |
| `Notifier.update`, `seen`, `forget` | owners by `host` | the same grouping; an owner that changes its place is forgotten at the old host and steps the new one (Q7) |
| `WindowFrames.key` | by host | Q8 |
| `PromptDraft.Key`, `prunePromptDrafts`, `onClose` | drafts of `owner.host` drop at the window's close | drafts drop when the connection ends |
| `reconcileFloats` (195) | owners of one instance | unchanged rule; a window that leaves a place leaves the election (Q6) |
| `NavigationHistory` in the owner | cleared by a fresh welcome | cleared by a change of place (Q9) |
| `Sidebar.sessionTitle`, `showSessions` | `NSMenu` pop-up | the title view with one or two lines; opens the panel |
| `SessionMenus.picker`, `updatePicker` | the menu | deleted; the Session menu of the menu bar stays (Q10) |
| `WindowTabs.hostLabel` (141, 170, 185, 189, 331) | label before the tabs | deleted with its width, tooltip and drawing |
| `SessionModel.Session.windowCount` | the picker's count | deleted with the picker |
| `window.title` in `present` (1556) and `invalidate` | `user@host / session — window` | unchanged text, from the current connection |
| `RTTDriver`, `Stress` | first owner of a host | the same, through the registry |

### 3.2 The menu panel

- One `SessionMenuPanel`, owned by `AppDelegate` as the palette's
  panel is: a borderless `NSPanel` anchored under the title of the
  window that opened it. It closes by the palette's rules (Escape,
  a click outside, another window becoming key, the app's
  deactivation) and after a session click, not after a host click.
- Its rows are a pure function of: the connections with their
  states and directory models, the recent hosts
  (`WindowRoutes.recent`), the session that each live window shows,
  and the anchor window. It has unit tests without AppKit. The row
  is a discriminated union: group header, session, host (idle,
  connecting, failed with its text), Connect to Remote Host…,
  separator, command.
- A session row's check is the anchor's session. Its window mark is
  set when another live owner shows that session of that host and
  server instance.
- The measures, the keys and the colours are those of the NOTES
  section; this plan does not repeat them.

## 4. The units

Units 1 and 2 need no answer from section 8 and go to `main` one
after the other. Units 3 to 5 change what a window is; each is
whole by itself, so each goes to `main` when its checks pass. If
the answers make unit 3 and unit 4 depend on each other, they go to
one branch that merges when both are done.

Every unit is an app unit: the manager follows AGENTS.md, "One
manager for each unit of work", records the visual snapshots once
at the end, and updates docs/design-app.md in the same unit.

**Unit 1. A connection for each host; no change of behaviour but
one.** Extract `Connection` and the registry from `WindowOwner`
(section 3, without the directory client). A window still has one
immutable host, and each request still opens a window. A connection
lives while a window uses it and ends with the last one, so the
lifetime is today's. The one visible change: two windows to one SSH
host share one master and forward, and a local restart needs no
notification. Tests: `RemoteTests` (both), `WindowOwnerTests`,
`FileMenuTests`, the hosted `NotificationTests`; a new test that
two owners of one SSH host start one master, and that the close of
one leaves the other connected. Docs: "One ko client", "Remote
hosts" (the `SSH` paragraph, "Outage", the ownership paragraph).

**Unit 2. The panel and the title, for the window's own place.**
Replace the `NSMenu` with the panel. It has one group (Local, or
the host's `user@host` with the cloud), the + on its header, the
session rows with the check, the window mark and Open in New
Window, then Rename Session… and Close Session. A session click
follows the user's rule inside the host: it switches this window,
or brings the window that shows the session to the front. Open in
New Window makes a window on the same connection and selects the
session. The remote title has two lines and the host label before
the tabs goes away. Mockup states 2, 3, 7, 8 and 9, and state 1
without its other groups. Delete `SessionMenus.picker`,
`WindowTabs.hostLabel` and `Session.windowCount`. Docs: "Sidebar"
(the toolbar paragraph), NOTES ("One session at a time", the menu).

**Unit 3. A window shows any connected place.** Add the directory
client and make the owner's host mutable. The menu lists a group
for each connection; a session click on another place switches the
window there. The registry, not the window, now keeps the
`Notifier`, draft, float and history rules of section 3.1. A
connection still ends with its last window, so a place that no
window shows becomes a recent-host row again. Mockup state 1 in
full and state 8 with two groups. Needs Q4, Q6, Q8, Q9 and Q10.
Docs: "One ko client", "Remote hosts", "Window frame", "Float
windows", "Navigation history", "Notifications".

**Unit 4. Hosts connect in the menu and stay connected.** The
recent-host rows connect in place (spinner, group, failure text,
retry), Connect to Remote Host… is the group's last row, and a
connection lives by the answer to Q1, with Disconnect. The failure
of a connection that no window shows follows Q2 and Q3. Mockup
states 4, 5 and 6. Needs Q1, Q2, Q3, Q11 and Q12. Docs: "Remote
hosts", "Version mismatch", "Refusal", "TLS servers".

**Unit 5. The entry points.** The URL, the App Intent, the
palette's Connect mode and recent-host rows, Connect to Local Host,
the Dock menu, the Dock reopen and the notification click route by
the answer to Q5; the palette's pane rows by Q4. `WindowRoutes`
keeps the launch gate and the recent list and loses the rule "one
window for each request". Docs: the entry-point paragraphs of
"Remote hosts", "Command palette", "Notifications" (Click).

**Unit 6, only if Q7 says so. Notifications of a connection.** The
notification entries move from the window to the connection, fed
by the directory client, so a connected host with no window
notifies and two windows do not repeat one notification.

When the last unit is on `main`, the design is in
docs/design-app.md, the NOTES section says "shipped", and this plan
is deleted.

## 5. Tests that must exist

- A pure test of the menu's rows for each mockup state, and a
  visual snapshot of each state, light and dark.
- Two windows on one SSH host: one master; the outage of the master
  shows the banner in both and one recovery loop runs.
- A window that goes from Local to a remote session and back: the
  old client is closed (the server lists one client fewer), the new
  one selects the named session, and no pane view of the old host
  stays.
- The click on a session that another window shows moves no
  client's selection (the server's `selected` count does not grow).
- A mismatch of a connection with two windows: one sheet, and
  Reconnect dials for both.
- The hosted routing tests (`FileMenuTests`) for each entry point
  of Q5, cold and warm, with the launch gate unchanged.

## 6. Risks

- **The size of unit 1.** `WindowOwner` has 2200 lines, and the
  generation check (`accepts`) guards every late callback. The
  split gives two generations: the connection's and the
  attachment's. A callback that checks the wrong one is a bug that
  shows only in an outage. Unit 1 changes no behaviour so that the
  existing outage tests find it.
- **One master for many windows.** Today a silent link of one
  window stops only that window's master. With one master, one
  wrong `KO_ERR_SILENT` cuts every window of the host. Only the
  directory client's report stops the master.
- **One more client for each connected host.** The directory
  client is a `/client` link (over HTTP/3, one more QUIC
  connection) and one more sign request at each TLS handshake. It
  appears in the server's client list and log under its own name.
  It never has focus and never sizes, so it changes no pane's size
  or focus (docs/protocol.md, section 3).
- **Two models of one layout.** A window's client and the
  directory client both hold the host's layout. The rule: a window
  reads its own client for everything that it shows; only the menu
  reads the directory client. A session that the menu lists can be
  gone when the click arrives; the switch then fails with a notice
  and the window stays.
- **The cost of a switch between places.** A switch closes every
  view and surface of the old place and restores the new ones over
  a new client. Over SSH that is the time of an attach today. If
  it is too slow, a later unit keeps the last attachment of a
  window alive; this plan does not.
- **The seen record and notifications.** `Notifier` reads the
  owners by host on every attendance change. A window that changes
  its place between two steps must be forgotten at the old host
  first, else its posted entries stay in Notification Center.
- **A sheet with no window.** The mismatch and identity sheets
  carry the only way to act (Restart Server, Pair Again). A rule
  that shows them late (Q2) must not lose them.
- **A local server that starts by itself.** If the menu always has
  the Local group (Q12), a cold launch from a URL starts a local
  ko server that the user did not ask for; it is a launchd job and
  outlives the app.
- **Tests.** About 17 test files read `owner.host` or `owners`.
  The 15-minute time box for test updates (AGENTS.md) applies to
  each unit; unit 1 is the one at risk.

## 7. Not in this plan

- No interactive SSH prompt. `BatchMode=yes` stays.
- No restore of remote connections at launch: "There is no remote
  restore" stays.
- No change of `ko_client`, the protocol, ko or the iOS client.
- No activity mark for a session in the menu or on the title.

## 8. Questions for the user

Each question has the designer's proposal (from the NOTES "Open"
list) or this plan's recommendation, and its cost.

**Q1. When does a connection end?** Designer: it stays while the
app runs; Disconnect is in the host header's context menu. Cost:
each host that was connected once keeps a master, a forward and a
client until quit, and its recovery loop runs with no deadline
while the host is away. The other choice: it ends with the last
window that shows it (today's rule, and what unit 3 ships); then
state 5 of the mockup, a connected host that no window shows,
lasts only while the menu is open. Recommendation: the designer's.
Two parts need an answer with it:

- What does Disconnect do to the windows that show the host?
  Recommendation: they close, as when the host's last session ends.
  The other choice: Disconnect is disabled while a window shows the
  host.
- How does a connected host in an outage look in the menu? The
  mockup has no such state. Recommendation: the group stays with
  its last sessions in the secondary colour and a spinner in the
  header's button column; a click on a session still switches, and
  the window shows the banner. This needs the designer.

**Q2. Where do the mismatch sheet and the TLS identity and
certificate sheets appear when no window shows the host?** (SSH has
no prompts, section 2.) Recommendation: a connect that the menu
started closes the menu and opens the sheet on the menu's window;
the row keeps the short reason in red. A connection that fails
later with no window keeps its state, shows the reason on its row
or group, and opens the sheet on the window that next clicks it.
Cost: the user learns of a later failure only in the menu. The
other choice is an app-modal alert at once, which interrupts work
in an unrelated window.

**Q3. What does a window show when its host fails?** Designer:
today's banner with Reconnect, unchanged. With it: the banner is
the same in every window of the host, Reconnect acts for all of
them, and the title's menu still works, so the user can leave to
another place. One part is open: the identity sheet's Close closes
the window today. Recommendation: it still closes that window; the
other windows of the host keep the banner.

**Q4. Do the palette's rows follow switch-or-focus?** The palette
has pane rows, not session rows, and today "never jumps to another
owner". Designer: yes. Then a pane row of a session that another
window shows brings that window to the front and selects the pane
there. Cost: it reverses the palette's rule, and the anchor is not
the window that acts. Two parts:

- Do Back and Forward, Next and Previous Session and a sidebar or
  notification jump follow it too? Recommendation: no. They move
  this window, as today; only the menu and the palette look at
  other windows.
- Does the palette list the panes of the other connected places?
  Recommendation: no, only the anchor's place, as today.

**Q5. Where does an outside request go?** Today the URL, the App
Intent, the Connect mode and Connect to Local Host each open a new
window on each request. Recommendation, one rule for all: connect
the host; if a window shows a session of it, bring the most
recently used one to the front; else open a new window on its
first session. A request never changes what an open window shows.
Then:

- Connect mode and the palette's recent-host row, asked from a
  window: the same rule, or switch the anchor window?
  Recommendation: the same rule. Cost: the menu's host row connects
  in place and opens nothing, so the two controls differ.
- Connect to Local Host (File menu, Dock menu, palette) loses its
  reason, "open Local again", because the menu always reaches
  Local. Recommendation: it stays with the rule above, so it opens
  a window only when no window shows Local. The other choice:
  remove it.
- The notification click with no window on the host: today a new
  window. Recommendation: unchanged.
- Which window comes to the front when several show the session
  (the menu click, state 3)? Recommendation: the most recently key.

**Q6. What happens to a place's floats when its last window
switches away?** Today a float outlives a session switch and ends
only with the window's client. Recommendation: the floats close
when no window shows their place, as at a window close today, and
come back when a window shows the place again. The other choice,
floats that stay, needs views on the directory client and is a
larger design.

**Q7. Does a connected host with no window post notifications?**
Today the entries belong to a window, a host with no window posts
nothing, and two windows of one server can repeat a notification.
Recommendation: yes, through unit 6, if Q1 keeps hosts connected;
else no. Cost: one more unit, and a click on such a notification
needs the rule of Q5.

**Q8. The window frame.** It is saved for each host. A window now
changes its host. Recommendation: one frame for the app, with the
cascade from any open window. Cost: Local and a remote host no
longer reopen at their own places. The other choice: the frame of
the host that the window shows when it is saved.

**Q9. Back and Forward across places.** A history entry has no
host, and a fresh welcome clears the history. Recommendation: a
change of place clears the window's history, so Back does not
return to the other host. The other choice: an entry carries the
host and the server instance, and Back switches the place again,
with the cost of an attach for each step.

**Q10. The Session menu of the menu bar.** It lists the sessions of
the key window's server, with Next and Previous Session.
Recommendation: it keeps the sessions of the window's place only,
and Next and Previous stay in that place and do not skip a session
that another window shows. The other choice: the same groups as the
panel, as plain items.

**Q11. Forget and Clear Recent Hosts.** Today they are in the
palette's Connect mode only (Forget in the recent row's context
menu). Recommendation: they stay there; the menu's host row gets no
context menu, and the connected host's header gets only
Disconnect.

**Q12. When does the app connect Local?** The menu always shows the
Local group, so a window on a remote host needs Local's sessions.
Recommendation: at the first Local window or the first open of a
menu, not at launch, so a cold URL launch that never opens the
menu starts no local server; the Local group shows a spinner for
that moment. The other choice: always at launch, which is simpler
and starts a server on every launch.

**Q13. The last session of a place ends.** Today every window of
that server closes. Recommendation: unchanged: a window whose place
has no session closes, and it does not move to another place by
itself.
