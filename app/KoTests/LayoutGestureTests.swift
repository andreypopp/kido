import AppKit
import KoClient
import KoClientKit
import KoModel
import PaneGeometry
import SidebarFeed
import XCTest
@testable import Kido

// Every gesture of the layout is one edit through the owner's LayoutEditor, against a private server.
@MainActor final class LayoutGestureTests: KoTestCase {
    private func owner(_ dir: String) throws -> WindowOwner {
        let board = NSPasteboard(name: .init("ko-gesture-" + UUID().uuidString))
        let owner = privateOwner(host: .local, runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)), start: false)
        owner.connection.testServerDir = dir
        addTeardownBlock { @MainActor in
            owner.close()
            board.releaseGlobally()
        }
        owner.start()
        return owner
    }

    private let sleep = #"{"pane":{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}}"#

    // An owner on a server with the given session list, shown.
    private func shown(_ sessions: String, server arguments: [String] = [], environment: [String: String] = [:]) throws -> (WindowOwner, KoClient) {
        let dir = try server(arguments: arguments, environment: environment)
        try put(#"{"revision":0,"layout":{"sessions":\#(sessions)}}"#, dir: dir)
        let owner = try owner(dir)
        wait("the owner shows the layout at its own size") {
            owner.testBanner.isHidden && owner.testSession?.windows.values.contains { !$0.isHidden && $0.visualGeometryReady } == true
        }
        return (owner, try XCTUnwrap(owner.testClient))
    }

    private func windows(_ client: KoClient) -> [KoSchema.Window] {
        (try? client.model()).map(\.layout.layout.windows) ?? []
    }

    private func floats(_ client: KoClient) -> [KoSchema.Float] { (try? client.model())?.layout.layout.openSessions.first?.floats ?? [] }

    private func panes(_ client: KoClient) -> [Pane] {
        guard let session = try? client.model().layout.layout.openSessions.first, let window = session.windows.first else { return [] }
        return Layout(window).root.panes + Layout(floats: session.floats, active: nil).root.panes
    }

    func testSplitUpMenuItemOpensAndSelectsAPaneAboveTheFocusedOne() throws {
        let item = try XCTUnwrap(PaneCommand.menu.submenu?.items.first { $0.title == "Split Up" })
        XCTAssertEqual(item.keyEquivalent, "")
        guard case .split(.up)? = item.representedObject as? PaneCommand else { return XCTFail("Split Up runs split up") }

        let (owner, client) = try shown(#"[{"name":"s","windows":[{"name":"w","tree":\#(sleep)}]}]"#)
        let session = try XCTUnwrap(owner.testSession)
        session.paneCommand(.split(.up), PaneID(number: 1))
        wait("a second pane above the first") {
            let panes = self.panes(client)
            guard panes.count == 2, let old = panes.first(where: { $0.id.number == 1 }), let new = panes.first(where: { $0.id.number == 2 }) else { return false }
            return new.geometry.x == old.geometry.x && new.geometry.y < old.geometry.y
        }
        wait("the split selects its new pane") { (try? client.model())?.selection.pane == PaneID(number: 2) }
    }

    func testPaneCommandsSplitZoomEqualizeAndSelect() throws {
        let (owner, client) = try shown(#"[{"name":"s","windows":[{"name":"w","tree":{"split":"h","children":[\#(sleep),\#(sleep)]}}]}]"#)
        let session = try XCTUnwrap(owner.testSession)
        let first = PaneID(number: 1), second = PaneID(number: 2)

        session.paneCommand(.split(.down), first)
        wait("a third pane below the first") {
            let panes = self.panes(client)
            guard panes.count == 3, let top = panes.first(where: { $0.id == first }), let new = panes.first(where: { $0.id.number == 3 }) else { return false }
            return new.geometry.x == top.geometry.x && new.geometry.y > top.geometry.y
        }
        wait("the split selects its new pane") { (try? client.model())?.selection.pane == PaneID(number: 3) }

        owner.window.makeFirstResponder(session.pane(first))
        session.paneCommand(.zoom, second)
        wait("the owner shows the zoom") { owner.testModel.map(\.layout.layout.windows)?.first?.zoom == PaneID(number: 2) }
        wait("the zoom selects its pane") { (try? client.model())?.selection.pane == PaneID(number: 2) }
        wait("the focus follows the zoomed pane") { owner.window.firstResponder === session.pane(second) }
        session.paneCommand(.zoom, second)
        wait("the owner shows the zoom ended") { owner.testModel.map(\.layout.layout.windows)?.first.map { $0.zoom == nil } == true }
        let revision = try client.model().layout.revision
        session.paneCommand(.zoom, second)
        session.paneCommand(.zoom, second)
        wait("two presses inside one round trip zoom and unzoom") { (try? client.model())?.layout.revision == revision + 2 }
        XCTAssertNil(windows(client).first?.zoom)

        ownerCaughtUp(owner, client)
        session.selectPane(first)
        wait("the first pane") { (try? client.model())?.selection.pane == PaneID(number: 1) }
        ownerCaughtUp(owner, client)
        session.paneCommand(.select(.right), first)
        wait("the pane on the right") { (try? client.model())?.selection.pane == PaneID(number: 2) }
        ownerCaughtUp(owner, client)
        session.paneCommand(.next, second)
        wait("the next pane wraps") { (try? client.model())?.selection.pane == PaneID(number: 1) }

        let wide = try XCTUnwrap(panes(client).first { $0.id == first }).geometry.width
        let step = 3 * (session.cell?.width ?? 1)
        session.paneCommand(.resize(.right, points: step), first)
        session.paneCommand(.resize(.right, points: step), first)
        wait("two presses inside one round trip are two steps") { self.panes(client).first { $0.id == first }?.geometry.width == wide + 6 }
        session.paneCommand(.resize(.right, points: step), second)
        wait("the last pane of a split moves its divider toward the edge") { self.panes(client).first { $0.id == first }?.geometry.width == wide + 9 }
        session.paneCommand(.zoom, first)
        wait("the zoom") { self.windows(client).first?.zoom == PaneID(number: 1) }
        session.paneCommand(.resize(.left, points: step), first)
        wait("a resize while zoomed unzooms and resizes the tiled panes") {
            self.windows(client).first?.zoom == nil && self.panes(client).first { $0.id == first }?.geometry.width == wide + 6
        }
        session.paneCommand(.equalize, second)
        wait("the split is even again") {
            let widths = self.panes(client).filter { $0.id != PaneID(number: 3) }.map(\.geometry.width)
            return widths.count == 2 && abs(widths[0] - widths[1]) <= 1
        }
    }

    func testADividerDragSendsOnlyItsLatestStepAndSettles() throws {
        let (owner, client) = try shown(#"[{"name":"s","windows":[{"name":"w","tree":{"split":"h","children":[\#(sleep),\#(sleep),\#(sleep)]}}]}]"#)
        let session = try XCTUnwrap(owner.testSession)
        let window = try XCTUnwrap(windows(client).first)
        let divider = try XCTUnwrap(Layout(window).root.dividers.first)
        let third = try XCTUnwrap(Layout(window).root.panes.last).geometry.width
        for position in 5...12 { session.edit(try XCTUnwrap(divider.resize(to: position)), .divider(PaneID(number: 1))) }
        XCTAssertTrue(session.editing())
        wait("the first pane has the last step's width") { self.panes(client).first?.geometry.width == 12 }
        wait("the edits settled") { !session.editing() }
        XCTAssertEqual(panes(client).last?.geometry.width, third, "the drag moves one divider only")
    }

    func testAFloatMovesAndRaisesThroughEdits() throws {
        let new = String(sleep.dropFirst(8).dropLast())
        let floats = #"[{"pane":\#(new),"x":2,"y":2,"cols":20,"rows":6},{"pane":\#(new),"x":10,"y":4,"cols":20,"rows":6}]"#
        let (owner, client) = try shown(#"[{"name":"s","windows":[{"name":"w","tree":\#(sleep)}],"floats":\#(floats)}]"#)
        let session = try XCTUnwrap(owner.testSession)
        session.edit(.float(KoSchema.EditFloat(pane: PaneID(number: 2), x: 7, y: 3)), .float(PaneID(number: 2)))
        wait("the float moved") { self.floats(client).first { $0.pane == PaneID(number: 2) }.map { [$0.x, $0.y] } == [7, 3] }
        let pane = try XCTUnwrap(session.pane(PaneID(number: 2)))
        pane.onSelect()
        wait("the selected float is on top") { self.floats(client).last?.pane == PaneID(number: 2) }
        wait("the float is selected") { (try? client.model())?.selection.pane == PaneID(number: 2) }
    }

    private func floatItem() throws -> NSMenuItem {
        let menu = try XCTUnwrap(PaneCommand.menu.submenu)
        return try XCTUnwrap(menu.items.first { if case .float? = $0.representedObject as? PaneCommand { true } else { false } })
    }

    private func toolbarButton(_ session: SessionView, _ pane: PaneID) throws -> IconButton {
        let chrome = try XCTUnwrap(session.views.flatMap(\.visualChromes).first { $0.pane == pane })
        let window = try XCTUnwrap(chrome.window)
        let point = NSPoint(x: chrome.toolbarFrame.midX, y: chrome.toolbarFrame.midY)
        chrome.mouseMoved(with: try XCTUnwrap(NSEvent.mouseEvent(with: .mouseMoved, location: chrome.convert(point, to: nil),
            modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 0, pressure: 0)))
        let toolbar = try XCTUnwrap(chrome.subviews.compactMap { $0 as? PaneToolbar }.first)
        return try XCTUnwrap(toolbar.subviews.compactMap { $0 as? IconButton }.first {
            ["Float pane", "Dock pane"].contains($0.accessibilityLabel() ?? "")
        })
    }

    func testToolbarFloatAndDockUseTheMenuCommand() throws {
        let (owner, client) = try shown(#"[{"name":"s","windows":[{"name":"w","tree":{"split":"h","children":[\#(sleep),\#(sleep),\#(sleep)]}}]}]"#)
        let session = try XCTUnwrap(owner.testSession)
        let first = PaneID(number: 1), second = PaneID(number: 2)
        let item = try floatItem()
        let button = try toolbarButton(session, second)
        XCTAssertEqual(item.keyEquivalent, "f")
        XCTAssertEqual(item.keyEquivalentModifierMask, [.command, .option])
        let view = try XCTUnwrap(session.pane(second))
        XCTAssertTrue(view.canPerformMenuItem(item))
        XCTAssertEqual(item.title, "Float Pane")
        XCTAssertEqual(try XCTUnwrap(client.model().layout.layout.openSessions.first).floatEdit(second, in: XCTUnwrap(windows(client).first)), .float(KoSchema.EditFloat(pane: second)))

        XCTAssertTrue(button.isEnabled)
        XCTAssertEqual(button.toolTip, "Float pane")
        XCTAssertEqual(owner.testModel?.selection.pane, first)
        let history = owner.testHistory
        button.performClick(nil)
        wait("the pane floats, placed by the server") { self.floats(client).map(\.pane) == [second] }
        wait("the float is the active pane") { owner.testModel?.selection.pane == second && owner.testNavigationIdle }
        XCTAssertEqual(owner.testHistory, history)
        wait("the item offers Dock Pane") { view.canPerformMenuItem(item) && item.title == "Dock Pane" }
        XCTAssertEqual(try XCTUnwrap(client.model().layout.layout.openSessions.first).floatEdit(second, in: XCTUnwrap(windows(client).first)), .unfloat(KoSchema.EditUnfloat(edge: .right, pane: second, target: first)))

        wait("the attached button now offers Dock") { button.accessibilityLabel() == "Dock pane" && button.isEnabled }
        XCTAssertTrue(try toolbarButton(session, second) === button)
        button.performClick(nil)
        wait("the float docks to the right of the first tiled pane") {
            let panes = self.panes(client)
            return self.floats(client).isEmpty == true && panes.map(\.id) == [first, second, PaneID(number: 3)]
                && panes[1].geometry.x > panes[0].geometry.x
        }
        wait("the docked pane stays active") { owner.testModel?.selection.pane == second && owner.testNavigationIdle }
        XCTAssertEqual(owner.testHistory, history)
    }

    func testAChildFloatDocksBesideItsParentFloatsAgainAndDocksAgain() throws {
        let dir = try server()
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"s","windows":[{"name":"w","tree":\#(sleep)}]}]}}"#, dir: dir)
        _ = try createPane(#"{"parent":"pane_1","close":"on_exit","command":{"type":"argv","argv":["/bin/sleep","60"]}}"#, dir: dir)
        let revision = try XCTUnwrap((JSONSerialization.jsonObject(with: Data(try output(["layout"], dir: dir).utf8)) as? [String: Any])?["revision"] as? Int)
        try put(#"{"revision":\#(revision),"layout":{"sessions":[{"name":"s","windows":[{"name":"w","tree":{"pane":"pane_1"}}],"floats":[{"pane":"pane_2","x":2,"y":2,"cols":20,"rows":6}]}]}}"#, dir: dir)
        let owner = try owner(dir)
        wait("the owner shows the layout") { owner.testSession?.windows.values.contains { !$0.isHidden && $0.visualGeometryReady } == true }
        let client = try XCTUnwrap(owner.testClient)
        let session = try XCTUnwrap(owner.testSession)
        let parent = PaneID(number: 1), editor = PaneID(number: 2)
        let item = try floatItem()
        wait("the editor float has a view") { session.pane(editor) != nil }
        let view = try XCTUnwrap(session.pane(editor))
        session.selectPane(editor)
        wait("the editor float is selected, and the item offers Dock Pane for it") { (try? client.model())?.selection.pane == editor && view.canPerformMenuItem(item) && item.title == "Dock Pane" }
        XCTAssertEqual(try XCTUnwrap(client.model().layout.layout.openSessions.first).floatEdit(editor, in: XCTUnwrap(windows(client).first)), .unfloat(KoSchema.EditUnfloat(edge: .right, pane: editor, target: parent)))

        for _ in 0..<2 {
            session.paneCommand(.float, editor)
            wait("the editor docks to the right of its parent") {
                let panes = self.panes(client)
                return self.floats(client).isEmpty == true && panes.map(\.id) == [parent, editor] && panes[1].geometry.x > panes[0].geometry.x
            }
            wait("the docked editor stays selected and offers Float Pane") { (try? client.model())?.selection.pane == editor && view.canPerformMenuItem(item) && item.title == "Float Pane" }
            XCTAssertEqual(try XCTUnwrap(client.model().layout.layout.openSessions.first).floatEdit(editor, in: XCTUnwrap(windows(client).first)), .float(KoSchema.EditFloat(pane: editor)))
            session.paneCommand(.float, editor)
            wait("the editor floats again over its parent") { self.floats(client).map(\.pane) == [editor] && self.panes(client).first { $0.id == parent }?.layer == .tiled }
            wait("the floating editor is selected and offers Dock Pane") { (try? client.model())?.selection.pane == editor && view.canPerformMenuItem(item) && item.title == "Dock Pane" }
        }
    }

    func testDockPaneIsOfferedForAFloatOverAPaneOfAChildWindow() throws {
        let dir = try server()
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"s","windows":[{"name":"w","tree":\#(sleep)}]}]}}"#, dir: dir)
        _ = try createPane(#"{"parent":"pane_1","close":"on_exit","command":{"type":"argv","argv":["/bin/sleep","60"]}}"#, dir: dir)
        _ = try createPane(#"{"parent":"pane_2","close":"on_exit","command":{"type":"argv","argv":["/bin/sleep","60"]}}"#, dir: dir)
        let revision = try XCTUnwrap((JSONSerialization.jsonObject(with: Data(try output(["layout"], dir: dir).utf8)) as? [String: Any])?["revision"] as? Int)
        try put(#"{"revision":\#(revision),"layout":{"sessions":[{"name":"s","windows":[{"name":"a","tree":{"pane":"pane_1"}},{"name":"b","tree":{"pane":"pane_2"}}],"floats":[{"pane":"pane_3","x":2,"y":2,"cols":20,"rows":6}]}]}}"#, dir: dir)
        let owner = try owner(dir)
        wait("the owner shows both windows") { owner.testModel?.layout.layout.locate(PaneID(number: 3))?.session.floats.count == 1 }
        XCTAssertEqual(owner.floatState(PaneID(number: 3)), .dock, "a child window's float docks beside its pane like any other float")
    }

    func testZoomAvailability() throws {
        let (owner, client) = try shown(#"[{"name":"s","windows":[{"name":"w","tree":\#(sleep)}]}]"#)
        let session = try XCTUnwrap(owner.testSession)
        let one = PaneID(number: 1)
        wait("the first pane is installed") { session.pane(one) != nil }
        let view = try XCTUnwrap(session.pane(one))
        let menu = try XCTUnwrap(PaneCommand.menu.submenu)
        let item = try XCTUnwrap(menu.items.first { if case .zoom? = $0.representedObject as? PaneCommand { true } else { false } })
        func check(_ enabled: Bool) throws {
            let float = try toolbarButton(session, one)
            let toolbar = try XCTUnwrap(float.superview)
            let zoom = try XCTUnwrap(toolbar.subviews.compactMap { $0 as? IconButton }.first { ["Zoom pane", "Unzoom pane"].contains($0.accessibilityLabel() ?? "") })
            XCTAssertEqual(zoom.isEnabled, enabled)
            XCTAssertEqual(view.canPerformMenuItem(item), enabled)
        }
        try check(false)
        session.paneCommand(.split(.right), one)
        wait("two panes") { self.panes(client).count == 2 }
        ownerCaughtUp(owner, client)
        try check(true)
        try client.delete(KO_DELETE_PANE, PaneID(number: 2))
        wait("one pane again") { self.panes(client).count == 1 }
        ownerCaughtUp(owner, client)
        try check(false)
        session.paneCommand(.zoom, one)
        wait("the sole pane is zoomed") { owner.testModel?.layout.layout.windows.first?.zoom == one }
        try check(false)
        XCTAssertNil(try XCTUnwrap(windows(client).first).effectiveZoom)
        let cleared = try client.edit(.zoom(.init(pane: nil, window: try XCTUnwrap(windows(client).first).id)))
        wait("the cleared zoom reaches the owner") { owner.testModel?.layout.revision == cleared.snapshot.revision }
        ownerCaughtUp(owner, client)
        session.paneCommand(.split(.right), one)
        wait("another tiled pane") { self.panes(client).count == 2 }
        ownerCaughtUp(owner, client)
        let other = try XCTUnwrap(panes(client).first { $0.id != one }?.id)
        session.paneCommand(.float, other)
        wait("one tiled pane and a float") { self.floats(client).first?.pane == other }
        ownerCaughtUp(owner, client)
        let edited = try client.edit(.zoom(.init(pane: one, window: try XCTUnwrap(windows(client).first).id)))
        wait("the stored zoom edit reaches the owner") { owner.testModel?.layout.revision == edited.snapshot.revision }
        ownerCaughtUp(owner, client)
        let stored = try XCTUnwrap(windows(client).first)
        XCTAssertEqual(stored.zoom, one)
        XCTAssertNil(stored.effectiveZoom)
        XCTAssertEqual(Layout(stored, visible: true).root.panes.count, 1)
        XCTAssertEqual(try XCTUnwrap(client.model().layout.layout.openSessions.first).floatState(other, in: stored), .dock)
        XCTAssertTrue(try XCTUnwrap(session.pane(other)).canPerformMenuItem(try floatItem()))
        try check(false)
    }

    func testToolbarFloatIsDisabledForTheLastTiledPaneAndWhileZoomed() throws {
        let (owner, client) = try shown(#"[{"name":"s","windows":[{"name":"w","tree":\#(sleep)}]}]"#)
        let session = try XCTUnwrap(owner.testSession)
        let item = try floatItem()
        wait("the owner installed the first pane") { session.pane(PaneID(number: 1)) != nil }
        let view = try XCTUnwrap(session.pane(PaneID(number: 1)))
        let button = try toolbarButton(session, view.pane)
        XCTAssertFalse(button.isEnabled)
        XCTAssertEqual(button.alphaValue, 0.35)
        XCTAssertFalse(view.canPerformMenuItem(item), "a window needs a tiled pane")
        XCTAssertNil(try XCTUnwrap(client.model().layout.layout.openSessions.first).floatEdit(PaneID(number: 1), in: XCTUnwrap(windows(client).first)))

        session.paneCommand(.split(.right), PaneID(number: 1))
        wait("two panes") { self.panes(client).count == 2 }
        wait("the owner installed the second pane") { session.pane(PaneID(number: 2)) != nil }
        let second = try XCTUnwrap(session.pane(PaneID(number: 2)))
        wait("the second pane can float") { second.canPerformMenuItem(item) }
        let secondButton = try toolbarButton(session, second.pane)
        XCTAssertTrue(secondButton.isEnabled)
        session.paneCommand(.zoom, PaneID(number: 2))
        wait("the zoom") { self.windows(client).first?.zoom == PaneID(number: 2) }
        wait("the owner's layout shows the zoom") { owner.testModel?.layout.layout.windows.first?.zoom == PaneID(number: 2) }
        wait("the attached Float button is disabled while zoomed") { !secondButton.isEnabled }
        XCTAssertEqual(secondButton.accessibilityLabel(), "Float pane")
        XCTAssertFalse(second.canPerformMenuItem(item), "disabled while zoomed")
        XCTAssertNil(try XCTUnwrap(client.model().layout.layout.openSessions.first).floatEdit(PaneID(number: 2), in: XCTUnwrap(windows(client).first)))
    }

    func testRefusedGripEditShowsItsFailureCard() throws {
        let (owner, _) = try shown(#"[{"name":"s","windows":[{"name":"w","tree":\#(sleep)}]}]"#)
        let session = try XCTUnwrap(owner.testSession)
        session.editSelecting(.dock(.init(edge: .right, pane: PaneID(number: 1), target: PaneID(number: 99))))
        wait("the refused dock shows its card") { owner.notices.testCards.count == 1 }
        let entry = try XCTUnwrap(owner.notices.testTransients.entries.first)
        XCTAssertEqual(entry.title, "Kido could not change the layout")
        XCTAssertFalse(entry.detail.isEmpty)
    }

    private func paneGrip(_ session: SessionView, _ pane: PaneID) throws -> IconButton {
        let toolbar = try XCTUnwrap(toolbarButton(session, pane).superview)
        return try XCTUnwrap(toolbar.subviews.compactMap { $0 as? IconButton }.first { $0.accessibilityLabel() == "Drag pane" })
    }

    func testGripAvailabilityAndCommittedSelection() throws {
        let (owner, client) = try shown(#"[{"name":"s","windows":[{"name":"w","tree":\#(sleep)}]}]"#)
        let session = try XCTUnwrap(owner.testSession)
        let one = PaneID(number: 1)
        XCTAssertFalse(try paneGrip(session, one).isEnabled)
        XCTAssertEqual(try paneGrip(session, one).alphaValue, 0.35)
        owner.newWindow()
        wait("the second window is shown") { owner.navigation.window == WindowID(number: 2) && owner.testNavigationIdle }
        owner.perform(.selectWindow(SessionID(number: 1), WindowID(number: 1)))
        wait("the first window is shown") { owner.navigation.window == WindowID(number: 1) && owner.testNavigationIdle }
        XCTAssertTrue(try paneGrip(session, one).isEnabled)
        session.paneCommand(.split(.right), one)
        wait("the split arrives") { self.windows(client).first?.panes.count == 2 }
        ownerCaughtUp(owner, client)
        let dragged = try XCTUnwrap(windows(client).first?.panes.last)
        XCTAssertNotEqual(dragged, one)
        let terminal = try XCTUnwrap(session.windows[WindowID(number: 1)])
        let submit = session.editSelecting
        var edits: [KoSchema.Edit] = []
        session.editSelecting = { edits.append($0); submit($0) }
        func drag(to point: CGPoint) throws {
            let chrome = try XCTUnwrap(terminal.visualChromes.first { $0.pane == one })
            let start = chrome.convert(CGPoint(x: chrome.bounds.midX, y: 12), to: nil)
            func event(_ type: NSEvent.EventType, _ point: CGPoint) throws -> NSEvent {
                try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: 0,
                    windowNumber: owner.window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
            }
            terminal.beginDrag(one, try event(.leftMouseDown, start))
            terminal.continueDrag(try event(.leftMouseDragged, point))
            terminal.continueDrag(try event(.leftMouseUp, point))
        }
        let target = try XCTUnwrap(terminal.visualChromes.first { $0.pane == dragged })
        try drag(to: target.convert(CGPoint(x: target.bounds.midX, y: target.bounds.midY), to: nil))
        wait("the swap selects the dragged pane") { owner.testModel?.selection.pane == one && !session.editing() }
        session.selectPane(dragged)
        wait("the other pane is selected") { owner.testModel?.selection.pane == dragged }
        ownerCaughtUp(owner, client)
        try drag(to: target.convert(CGPoint(x: target.bounds.maxX - 8, y: target.bounds.midY), to: nil))
        wait("the dock selects the dragged pane") { owner.testModel?.selection.pane == one && !session.editing() }
        session.selectPane(dragged)
        wait("the other pane is selected before the window-edge drop") { owner.testModel?.selection.pane == dragged }
        ownerCaughtUp(owner, client)
        try drag(to: target.convert(CGPoint(x: 4, y: target.bounds.midY), to: nil))
        wait("the window-edge dock selects the dragged pane") { owner.testModel?.selection.pane == one && !session.editing() }
        XCTAssertEqual(edits, [.swap(.init(other: dragged, pane: one)), .dock(.init(edge: .right, pane: one, target: dragged)),
                               .dockWindow(.init(edge: .left, pane: one, window: WindowID(number: 1)))])
    }

    private func assertPaneClick(_ owner: WindowOwner, _ id: PaneID) throws {
        let pane = try XCTUnwrap(owner.testSession?.pane(id))
        owner.window.makeFirstResponder(nil)
        XCTAssertFalse(owner.window.firstResponder === pane)
        let point = pane.convert(CGPoint(x: pane.bounds.midX, y: pane.bounds.midY), to: nil)
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            NSApp.sendEvent(try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: 0,
                windowNumber: owner.window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1)))
        }
        XCTAssertTrue(owner.window.firstResponder === pane, "a pane receives a click after the drag monitor is removed")
    }

    func testPaneDragSpringLoadsWithoutSelectingAndCommitsOneVisit() throws {
        let (owner, client) = try shown(#"[{"name":"s","windows":[{"name":"a","tree":{"split":"h","children":[\#(sleep),\#(sleep)]}},{"name":"b","tree":\#(sleep)},{"name":"c","tree":\#(sleep)}]}]"#)
        let session = try XCTUnwrap(owner.testSession)
        let source = PaneID(number: 2), target = PaneID(number: 3)
        let first = WindowID(number: 1), second = WindowID(number: 2), third = WindowID(number: 3)
        owner.sidebar.isCollapsed = false
        owner.window.contentView?.superview?.layoutSubtreeIfNeeded()
        let driver = try XCTUnwrap(session.windows[first])
        let chrome = try XCTUnwrap(driver.visualChromes.first { $0.pane == source })
        let start = chrome.convert(CGPoint(x: chrome.bounds.midX, y: 12), to: nil)
        func event(_ type: NSEvent.EventType, _ point: CGPoint) throws -> NSEvent {
            try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: 0,
                windowNumber: owner.window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        }
        func row(_ window: WindowID) throws -> CGPoint {
            let list = owner.sidebar.list
            let index = try XCTUnwrap(list.visualEntries.firstIndex { if case .pane(_, let row) = $0 { row.root == window } else { false } })
            let rect = list.table.rect(ofRow: index)
            return list.table.convert(CGPoint(x: rect.midX, y: rect.midY), to: nil)
        }
        let selection = try client.model().selection
        let history = owner.testHistory
        session.springLoadDelay = 0.01
        try driver.beginDrag(source, event(.leftMouseDown, start))
        try driver.continueDrag(event(.leftMouseDragged, row(second)))
        wait("the second window spring-loads") { owner.shownWindow == second }
        XCTAssertEqual(try client.model().selection, selection)
        XCTAssertEqual(owner.testHistory, history)
        let escape = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
            windowNumber: owner.window.windowNumber, context: nil, characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}", isARepeat: false, keyCode: 53))
        NSApp.sendEvent(escape)
        XCTAssertEqual(owner.shownWindow, first)
        XCTAssertEqual(owner.testHistory, history)
        XCTAssertFalse(driver.visualSidebarDragMonitoring)
        XCTAssertNil(session.reorder.gesture)
        try assertPaneClick(owner, PaneID(number: 1))

        try driver.beginDrag(source, event(.leftMouseDown, start))
        try driver.continueDrag(event(.leftMouseDragged, row(second)))
        try driver.continueDrag(event(.leftMouseUp, row(second)))
        XCTAssertEqual(owner.shownWindow, first)
        XCTAssertEqual(windows(client).count, 3)

        var shown: [WindowID] = []
        let show = session.springLoadWindow
        session.springLoadWindow = { shown.append($0); show($0, $1) }
        try driver.beginDrag(source, event(.leftMouseDown, start))
        try driver.continueDrag(event(.leftMouseDragged, row(second)))
        try driver.continueDrag(event(.leftMouseDragged, row(third)))
        wait("the restarted timer shows only the third window") { owner.shownWindow == third }
        XCTAssertEqual(shown, [third])
        _ = try client.edit(.renameWindow(.init(name: "renamed", window: third)))
        wait("an unrelated refresh arrives during the spring-load") { owner.testModel?.layout.layout.window(third)?.name == "renamed" }
        XCTAssertEqual(owner.shownWindow, third)
        XCTAssertEqual(try client.model().selection, selection)
        driver.cancelDrag()
        XCTAssertNil(session.reorder.gesture)

        try driver.beginDrag(source, event(.leftMouseDown, start))
        try driver.continueDrag(event(.leftMouseDragged, row(second)))
        wait("the destination is ready") { owner.shownWindow == second && session.windows[second]?.visualGeometryReady == true }
        let destination = try XCTUnwrap(session.windows[second])
        let targetChrome = try XCTUnwrap(destination.visualChromes.first { $0.pane == target })
        let end = targetChrome.convert(CGPoint(x: targetChrome.bounds.maxX - 30, y: targetChrome.bounds.midY), to: nil)
        var edits: [KoSchema.Edit] = []
        let submit = session.editSelecting
        session.editSelecting = { edits.append($0); submit($0) }
        try driver.continueDrag(event(.leftMouseDragged, end))
        if case .panes(let id)? = owner.sidebar.list.paneDrag?.target { XCTAssertEqual(id, second) }
        else { XCTFail("the arrived window keeps its outline over the pane area") }
        try driver.continueDrag(event(.leftMouseUp, end))
        XCTAssertEqual(edits, [.dock(.init(edge: .right, pane: source, target: target))])
        wait("the move selects its pane") {
            owner.shownWindow == second && owner.testModel?.selection.pane == source && owner.testNavigationIdle
        }
        XCTAssertEqual(owner.testHistory.target(.back), history.current)
        XCTAssertNil(owner.testHistory.target(.forward))
        XCTAssertNil(session.reorder.gesture)
        XCTAssertFalse(driver.visualSidebarDragMonitoring)
        try assertPaneClick(owner, target)
    }

    private struct DockDrag {
        let owner: WindowOwner
        let client: KoClient
        let session: SessionView
        let layer: WindowView
        let host: FloatWindow
        let start: NSPoint

        @MainActor func event(_ type: NSEvent.EventType, _ screen: NSPoint) throws -> NSEvent {
            try XCTUnwrap(NSEvent.mouseEvent(with: type, location: host.convertPoint(fromScreen: screen), modifierFlags: [], timestamp: 0,
                windowNumber: host.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        }
        @MainActor func press() throws { host.sendEvent(try event(.leftMouseDown, start)) }
        @MainActor func drag(_ screen: NSPoint) throws { layer.continueDrag(try event(.leftMouseDragged, screen)) }
        @MainActor func release(_ screen: NSPoint) throws { layer.continueDrag(try event(.leftMouseUp, screen)) }
        @MainActor func row(_ window: WindowID) throws -> NSPoint {
            let list = owner.sidebar.list
            let index = try XCTUnwrap(list.visualEntries.firstIndex { if case .pane(_, let row) = $0 { row.root == window } else { false } })
            let rect = list.table.rect(ofRow: index)
            return owner.window.convertPoint(toScreen: list.table.convert(NSPoint(x: rect.midX, y: rect.midY), to: nil))
        }
        // A point of a pane of a window, `inset` points left of its right side.
        @MainActor func side(_ pane: PaneID, of window: WindowID, inset: CGFloat) throws -> NSPoint {
            let chrome = try XCTUnwrap(session.windows[window]?.visualChromes.first { $0.pane == pane })
            return owner.window.convertPoint(toScreen: chrome.convert(NSPoint(x: chrome.bounds.maxX - inset, y: chrome.bounds.midY), to: nil))
        }
    }

    private let floatingID = PaneID(number: 4), firstWindow = WindowID(number: 1), secondWindow = WindowID(number: 2)

    // Window a holds panes 1 and 2, window b pane 3, and pane 4 floats.
    private func dockDrag() async throws -> DockDrag {
        let new = String(sleep.dropFirst(8).dropLast())
        let dir = try server()
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"s","windows":[{"name":"a","tree":{"split":"h","children":[\#(sleep),\#(sleep)]}},{"name":"b","tree":\#(sleep)}],"floats":[{"pane":\#(new),"x":2,"y":2,"cols":24,"rows":8}]}]}}"#, dir: dir)
        let owner = try owner(dir)
        owner.window.orderFront(nil)
        owner.sidebar.isCollapsed = false
        await waitAsync("the owner shows the layout and its float") {
            owner.testBanner.isHidden && owner.testSession?.windows.values.contains { !$0.isHidden && $0.visualGeometryReady } == true
                && owner.testSession?.pane(self.floatingID)?.window is FloatWindow
                && owner.testSession?.floatLayer(of: self.floatingID)?.visualGeometryReady == true
        }
        owner.window.contentView?.superview?.layoutSubtreeIfNeeded()
        let session = try XCTUnwrap(owner.testSession), client = try XCTUnwrap(owner.testClient)
        session.selectPane(floatingID)
        await waitAsync("the float is selected") { owner.testModel?.selection.pane == self.floatingID && owner.testNavigationIdle }
        await waitAsync("the owner has the selection") { owner.testModel?.layout.revision == (try? client.model())?.layout.revision }
        let button = try toolbarButton(session, floatingID)
        await waitAsync("the toolbar takes a click") { button.superview?.alphaValue ?? 0 > 0 }
        let host = try XCTUnwrap(button.window as? FloatWindow)
        XCTAssertNotNil(button.press)
        return DockDrag(owner: owner, client: client, session: session, layer: try XCTUnwrap(session.floatLayer(of: floatingID)), host: host,
                        start: host.convertPoint(toScreen: button.convert(NSPoint(x: button.bounds.midX, y: button.bounds.midY), to: nil)))
    }

    private func assertDockDragEnded(_ drag: DockDrag) {
        XCTAssertFalse(drag.layer.visualPaneDragging)
        XCTAssertFalse(drag.layer.visualSidebarDragMonitoring)
        XCTAssertNil(drag.session.reorder.gesture)
        XCTAssertEqual(drag.host.alphaValue, 1)
    }

    private func springLoad(_ drag: DockDrag) async throws {
        drag.session.springLoadDelay = 0.01
        try drag.press()
        try drag.drag(drag.row(secondWindow))
        await waitAsync("the second window spring-loads") { drag.owner.shownWindow == self.secondWindow && drag.session.windows[self.secondWindow]?.visualGeometryReady == true }
    }

    private func activate(_ drag: DockDrag) async {
        if !NSApp.isActive {
            let activated = expectation(forNotification: NSApplication.didBecomeActiveNotification, object: NSApp)
            NSApp.activate(ignoringOtherApps: true)
            await fulfillment(of: [activated], timeout: 5)
        }
        drag.host.makeKeyAndOrderFront(nil)
        await waitAsync("the float is key") { drag.host.isKeyWindow && drag.owner.testNavigationIdle }
    }

    func testASpringLoadAndEscapeKeepTheFloatKey() async throws {
        let policy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.regular)
        defer { NSApp.setActivationPolicy(policy) }
        let drag = try await dockDrag()
        await activate(drag)
        let pane = try XCTUnwrap(drag.session.pane(floatingID))
        XCTAssertTrue(drag.host.isKeyWindow)
        try await springLoad(drag)
        XCTAssertTrue(drag.layer.visualPaneDragging)
        XCTAssertTrue(drag.host.isKeyWindow)
        NSApp.sendEvent(try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
            windowNumber: drag.host.windowNumber, context: nil, characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}", isARepeat: false, keyCode: 53)))
        XCTAssertEqual(drag.owner.shownWindow, firstWindow)
        XCTAssertTrue(drag.host.isKeyWindow)
        XCTAssertTrue(drag.host.firstResponder === pane.inputResponder)
        assertDockDragEnded(drag)
    }

    func testADockButtonClickDocksOnce() async throws {
        let drag = try await dockDrag()
        let revision = try drag.client.model().layout.revision
        try drag.press()
        let near = NSPoint(x: drag.start.x + 2, y: drag.start.y - 2)
        drag.host.sendEvent(try drag.event(.leftMouseDragged, near))
        XCTAssertEqual(drag.host.alphaValue, 1)
        drag.host.sendEvent(try drag.event(.leftMouseUp, near))
        await waitAsync("the float docks") { self.floats(drag.client).isEmpty && drag.owner.testNavigationIdle }
        XCTAssertEqual(try drag.client.model().layout.revision, revision + 1)
        assertDockDragEnded(drag)
    }

    func testADockButtonDragDocksAtAPaneEdgeAndAtTheWindowEdge() async throws {
        let policy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.regular)
        defer { NSApp.setActivationPolicy(policy) }
        for (inset, expected) in [(CGFloat(30), KoSchema.Edit.dock(.init(edge: .right, pane: PaneID(number: 4), target: PaneID(number: 2)))),
                                  (4, .dockWindow(.init(edge: .right, pane: PaneID(number: 4), window: WindowID(number: 1))))] {
            let drag = try await dockDrag()
            await activate(drag)
            var edits: [KoSchema.Edit] = []
            let dock = drag.session.dockFloat
            drag.session.dockFloat = { edits.append($0); dock($0, $1, $2) }
            let end = try drag.side(PaneID(number: 2), of: firstWindow, inset: inset)
            try drag.press()
            try drag.drag(end)
            XCTAssertEqual(drag.host.alphaValue, drag.owner.runtime.chromeTheme.outageAlpha)
            XCTAssertNotNil(drag.session.windows[firstWindow]?.visualPreview.rect)
            XCTAssertNil(drag.layer.visualGhost)
            try drag.release(end)
            XCTAssertEqual(edits, [expected])
            assertDockDragEnded(drag)
            await waitAsync("\(expected): the docked pane is selected") {
                self.floats(drag.client).isEmpty && drag.owner.testModel?.selection.pane == self.floatingID && drag.owner.testNavigationIdle
            }
            await waitAsync("\(expected): its window is key") { drag.owner.window.isKeyWindow }
        }
    }

    func testADockButtonDragKeepsTheSpringLoadedWindow() async throws {
        let policy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.regular)
        defer { NSApp.setActivationPolicy(policy) }
        let drag = try await dockDrag()
        await activate(drag)
        try await springLoad(drag)
        _ = try drag.client.select(KO_SELECT_PANE, PaneID(number: 1))
        await waitAsync("the owner has the tiled selection") { drag.owner.testModel?.selection.pane == PaneID(number: 1) }
        XCTAssertEqual(drag.owner.shownWindow, secondWindow)
        XCTAssertTrue(drag.layer.visualPaneDragging)
        XCTAssertTrue(drag.host.isKeyWindow)
        drag.layer.cancelDrag()
        assertDockDragEnded(drag)
    }

    func testADockButtonDropInASpringLoadedWindowRecordsOneVisit() async throws {
        let drag = try await dockDrag()
        drag.session.selectPane(PaneID(number: 1))
        await waitAsync("history is at a tiled pane") { drag.owner.testHistory.current?.pane == PaneID(number: 1) && drag.owner.testNavigationIdle }
        // Another client selects the float, so the press records no visit of its own.
        _ = try drag.client.select(KO_SELECT_PANE, floatingID)
        await waitAsync("the float is selected") { drag.owner.testModel?.selection.pane == self.floatingID }
        let history = drag.owner.testHistory
        try await springLoad(drag)
        XCTAssertEqual(drag.owner.testHistory, history)
        let end = try drag.side(PaneID(number: 3), of: secondWindow, inset: 30)
        try drag.drag(end)
        try drag.release(end)
        await waitAsync("the pane docks in the second window") {
            self.windows(drag.client).last?.panes == [PaneID(number: 3), self.floatingID]
                && drag.owner.testModel?.layout.revision == (try? drag.client.model())?.layout.revision
                && !drag.session.editing() && drag.owner.testNavigationIdle
        }
        XCTAssertEqual(drag.owner.shownWindow, secondWindow)
        XCTAssertEqual(drag.owner.testHistory.current?.window, secondWindow)
        XCTAssertEqual(drag.owner.testHistory.current?.pane, floatingID)
        XCTAssertEqual(drag.owner.testHistory.target(.back), history.current)
        XCTAssertNil(drag.owner.testHistory.target(.forward))
        assertDockDragEnded(drag)
    }

    func testEscapeRestoresADockButtonDrag() async throws {
        let drag = try await dockDrag()
        let frame = drag.host.frame
        var edits: [KoSchema.Edit] = []
        drag.session.edit = { edit, _ in edits.append(edit) }
        drag.session.editSelecting = { edits.append($0) }
        drag.session.dockFloat = { edit, _, _ in edits.append(edit) }
        try await springLoad(drag)
        NSApp.sendEvent(try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
            windowNumber: drag.host.windowNumber, context: nil, characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}", isARepeat: false, keyCode: 53)))
        XCTAssertEqual(drag.owner.shownWindow, firstWindow)
        XCTAssertEqual(drag.host.frame, frame)
        assertDockDragEnded(drag)
        XCTAssertEqual(edits, [])
    }

    func testADockButtonDropOnTheListTailBreaksThePane() async throws {
        let drag = try await dockDrag()
        var edits: [KoSchema.Edit] = []
        let submit = drag.session.editSelecting
        drag.session.editSelecting = { edits.append($0); submit($0) }
        let list = drag.owner.sidebar.list
        try await springLoad(drag)
        list.layoutSubtreeIfNeeded()
        let tail = list.visualTailFrame
        let end = drag.owner.window.convertPoint(toScreen: list.convert(NSPoint(x: tail.midX, y: tail.midY), to: nil))
        try drag.drag(end)
        XCTAssertEqual(list.paneDrag?.target, .newWindow)
        try drag.release(end)
        XCTAssertEqual(edits.count, 1)
        guard case .breakPane(let move)? = edits.first else { return XCTFail("the drop breaks the pane") }
        XCTAssertEqual(move.pane, floatingID)
        XCTAssertNil(move.source)
        assertDockDragEnded(drag)
        await waitAsync("the pane has a new window") {
            self.windows(drag.client).count == 3 && drag.owner.testHistory.current?.pane == self.floatingID
                && drag.owner.testHistory.current?.window != self.firstWindow && drag.owner.testNavigationIdle
        }
        XCTAssertEqual(drag.owner.testHistory.target(.back)?.window, firstWindow)
    }

    func testALayoutThatRemovesTheFloatEndsADockButtonDrag() async throws {
        let drag = try await dockDrag()
        try drag.press()
        try drag.drag(drag.row(secondWindow))
        XCTAssertTrue(drag.layer.visualSidebarDragMonitoring)
        _ = try drag.client.edit(.dock(.init(edge: .right, pane: floatingID, target: PaneID(number: 3))))
        await waitAsync("the owner shows the docked pane") { drag.owner.testModel?.layout.layout.locate(self.floatingID).map { if case .tiled = $0.place { true } else { false } } == true }
        XCTAssertFalse(drag.layer.visualPaneDragging)
        XCTAssertFalse(drag.layer.visualSidebarDragMonitoring)
        XCTAssertNil(drag.session.reorder.gesture)
        XCTAssertNil(drag.owner.sidebar.list.paneDrag)
    }

    func testPaneGripDropsIntoANewWindowFromTheListTail() throws {
        let (owner, client) = try shown(#"[{"name":"source","windows":[{"name":"a","tree":{"split":"h","children":[\#(sleep),\#(sleep)]}},{"name":"b","tree":\#(sleep)}]},{"name":"other","windows":[{"name":"c","tree":\#(sleep)}]}]"#)
        let source = PaneID(number: 2), first = WindowID(number: 1), second = WindowID(number: 2)
        let session = try XCTUnwrap(owner.testSession)
        let driver = try XCTUnwrap(session.windows[first])
        let list = owner.sidebar.list
        owner.sidebar.isCollapsed = false
        owner.window.contentView?.superview?.layoutSubtreeIfNeeded()
        owner.window.orderFront(nil)
        let grip = try paneGrip(session, source)
        let filterControl = list.visualFilterControl
        func tailPoint(deep: Bool = false) -> NSPoint {
            let frame = list.visualTailFrame
            return list.convert(NSPoint(x: frame.midX, y: deep ? frame.maxY - 5 : frame.minY + 5), to: nil)
        }
        func event(_ type: NSEvent.EventType, at view: NSView) throws -> NSEvent {
            try event(type, at: view.convert(NSPoint(x: view.bounds.midX, y: view.bounds.midY), to: nil))
        }
        func event(_ type: NSEvent.EventType, at point: NSPoint) throws -> NSEvent {
            if type == .keyDown {
                return try XCTUnwrap(NSEvent.keyEvent(with: type, location: point, modifierFlags: [], timestamp: 0,
                    windowNumber: owner.window.windowNumber, context: nil, characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}", isARepeat: false, keyCode: 53))
            }
            return try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: type == .leftMouseUp ? .option : [], timestamp: 0,
                windowNumber: owner.window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        }
        var edits: [KoSchema.Edit] = []
        let submit = session.editSelecting
        session.editSelecting = { edits.append($0); submit($0) }
        let before = try client.model()
        let history = owner.testHistory
        let pid = try XCTUnwrap(before.pane(source)?.pid)
        owner.sidebarContents = { owner in
            let current = owner.currentSidebarContent
            guard list.filter.grouped, let snapshot = current.snapshot, let target = current.target, let scope = current.scope else { return .current(current) }
            let section = SessionSection(target: target, name: "source", place: .local, presence: .selected,
                                         snapshot: snapshot, scope: scope, projection: current.projection)
            return .sections([.local(target.place, .ready, [section])])
        }
        for filter in [SidebarFilter.session, .location, .all] {
            owner.sidebar.filter = filter
            owner.refreshSidebar()
            list.layoutSubtreeIfNeeded()
            grip.mouseDown(with: try event(.leftMouseDown, at: grip))
            grip.mouseDragged(with: try event(.leftMouseDragged, at: filterControl))
            XCTAssertNotEqual(list.paneDrag?.target, .newWindow)
            XCTAssertEqual(filterControl.accessibilityLabel(), filter.label)
            if filter.grouped {
                let index = try XCTUnwrap(list.visualEntries.firstIndex { if case .newSession = $0 { true } else { false } })
                let rect = list.table.rect(ofRow: index)
                let cell = try XCTUnwrap(list.table.view(atColumn: 0, row: index, makeIfNecessary: true))
                driver.continueDrag(try event(.leftMouseDragged, at: list.table.convert(NSPoint(x: rect.midX, y: rect.midY), to: nil)))
                XCTAssertNotEqual(list.paneDrag?.target, .newWindow)
                XCTAssertEqual(cell.alphaValue, list.theme.outageAlpha)
            } else if !list.runtimeSection.isHidden {
                driver.continueDrag(try event(.leftMouseDragged, at: list.runtimeSection))
                XCTAssertNotEqual(list.paneDrag?.target, .newWindow)
            }
            driver.continueDrag(try event(.leftMouseDragged, at: tailPoint(deep: filter.grouped)))
            XCTAssertEqual(list.visualListTail.accessibilityLabel(), filter.grouped ? "New Window · source" : "New Window")
            XCTAssertEqual(list.paneDrag?.target, .newWindow)
            NSApp.sendEvent(try event(.keyDown, at: filterControl))
            XCTAssertTrue(list.visualListTail.isHidden)
            XCTAssertEqual(filterControl.accessibilityLabel(), filter.label)
            XCTAssertNil(session.reorder.gesture)
            XCTAssertFalse(driver.visualSidebarDragMonitoring)
        }
        owner.sidebar.filter = .session
        owner.refreshSidebar()
        list.layoutSubtreeIfNeeded()
        grip.mouseDown(with: try event(.leftMouseDown, at: grip))
        grip.mouseDragged(with: try event(.leftMouseDragged, at: tailPoint()))
        let current = owner.currentSidebarContent
        let target = try XCTUnwrap(current.target)
        for foreign in [SessionMenuRow.Target(place: UUID(), instance: target.instance, session: target.session),
                        .init(place: target.place, instance: target.instance, session: SessionID(number: 2))] {
            list.show(.current(.init(target: foreign, snapshot: current.snapshot, scope: current.scope, projection: current.projection)))
            XCTAssertTrue(list.visualListTail.isHidden)
        }
        grip.mouseUp(with: try event(.leftMouseUp, at: tailPoint()))
        XCTAssertTrue(edits.isEmpty)
        XCTAssertEqual(owner.testHistory, history)
        owner.refreshSidebar()
        list.layoutSubtreeIfNeeded()

        func springEvent() throws -> NSEvent {
            let index = try XCTUnwrap(list.visualEntries.firstIndex { if case .pane(_, let row) = $0 { row.root == second } else { false } })
            let rect = list.table.rect(ofRow: index)
            return try event(.leftMouseDragged, at: list.table.convert(NSPoint(x: rect.midX, y: rect.midY), to: nil))
        }
        session.springLoadDelay = 60
        grip.mouseDown(with: try event(.leftMouseDown, at: grip))
        grip.mouseDragged(with: try springEvent())
        XCTAssertTrue(driver.visualSpringScheduled)
        driver.continueDrag(try event(.leftMouseDragged, at: tailPoint()))
        XCTAssertEqual(list.paneDrag?.target, .newWindow)
        XCTAssertFalse(driver.visualSpringScheduled)
        NSApp.sendEvent(try event(.keyDown, at: filterControl))

        session.springLoadDelay = 0.01
        grip.mouseDown(with: try event(.leftMouseDown, at: grip))
        grip.mouseDragged(with: try springEvent())
        wait("the second window spring-loads") { owner.shownWindow == second }
        driver.continueDrag(try event(.leftMouseDragged, at: tailPoint()))
        XCTAssertEqual(list.paneDrag?.target, .newWindow)
        XCTAssertFalse(driver.visualSpringScheduled)
        NSApp.sendEvent(try event(.keyDown, at: filterControl))
        XCTAssertEqual(owner.shownWindow, first)
        XCTAssertEqual(owner.testHistory, history)

        grip.mouseDown(with: try event(.leftMouseDown, at: grip))
        grip.mouseDragged(with: try springEvent())
        wait("the second window spring-loads again") { owner.shownWindow == second }
        NSApp.sendEvent(try event(.leftMouseUp, at: tailPoint(deep: true)))
        XCTAssertEqual(edits, [.breakPane(.init(pane: source, session: SessionID(number: 1), source: .init(window: first)))])
        wait("the moved pane receives focus in its new window") {
            owner.testNavigationIdle && owner.testModel?.selection.pane == source && owner.shownWindow == WindowID(number: 4)
                && owner.window.firstResponder === session.pane(source)
        }
        let after = try client.model()
        let windows = try XCTUnwrap(after.layout.layout.openSessions.first?.windows)
        XCTAssertEqual(windows.map(\.id), [first, WindowID(number: 4), second])
        XCTAssertEqual(windows.map(\.panes), [[PaneID(number: 1)], [source], [PaneID(number: 3)]])
        XCTAssertEqual(after.pane(source)?.pid, pid)
        XCTAssertEqual(after.pane(source)?.command, before.pane(source)?.command)
        XCTAssertEqual(after.layout.layout.openSessions.last, before.layout.layout.openSessions.last)
        XCTAssertEqual(owner.testHistory.target(.back)?.window, first)
        XCTAssertNil(list.paneDrag)
        XCTAssertNil(session.reorder.gesture)
        XCTAssertFalse(driver.visualSidebarDragMonitoring)
    }

    func testListTailRefusesTheLastTiledPaneEvenWithAFloat() throws {
        let (owner, client) = try shown(#"[{"name":"s","windows":[{"name":"a","tree":{"split":"h","children":[\#(sleep),\#(sleep),\#(sleep)]}},{"name":"b","tree":\#(sleep)}]}]"#)
        let session = try XCTUnwrap(owner.testSession)
        let source = PaneID(number: 1), peer = PaneID(number: 2), floating = PaneID(number: 3)
        let first = WindowID(number: 1)
        _ = try client.edit(.float(.init(pane: floating)))
        ownerCaughtUp(owner, client)
        let driver = try XCTUnwrap(session.windows[first])
        owner.window.orderFront(nil)
        owner.sidebar.isCollapsed = false
        owner.window.contentView?.superview?.layoutSubtreeIfNeeded()
        let list = owner.sidebar.list
        let tail = list.visualTailFrame
        let end = list.convert(NSPoint(x: tail.midX, y: tail.midY), to: nil)
        func event(_ type: NSEvent.EventType, at point: NSPoint) throws -> NSEvent {
            return try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: 0,
                windowNumber: owner.window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        }
        var button = try paneGrip(session, source)
        button.mouseDown(with: try event(.leftMouseDown, at: button.convert(NSPoint(x: button.bounds.midX, y: button.bounds.midY), to: nil)))
        button.mouseDragged(with: try event(.leftMouseDragged, at: end))
        XCTAssertEqual(list.paneDrag?.target, .newWindow)
        _ = try client.edit(.float(.init(pane: source)))
        wait("a layer change cancels the offered drop") { session.pane(source)?.window is FloatWindow && list.paneDrag == nil }
        XCTAssertNil(session.reorder.gesture)
        XCTAssertFalse(driver.visualSidebarDragMonitoring)
        _ = try client.edit(.unfloat(.init(edge: .left, pane: source, target: peer)))
        wait("the source returns to its tiled window") { session.pane(source)?.window === owner.window && owner.testModel?.layout.layout.window(first)?.panes.count == 2 }
        button = try paneGrip(session, source)
        button.mouseDown(with: try event(.leftMouseDown, at: button.convert(NSPoint(x: button.bounds.midX, y: button.bounds.midY), to: nil)))
        button.mouseDragged(with: try event(.leftMouseDragged, at: end))
        XCTAssertEqual(list.paneDrag?.target, .newWindow)
        try client.delete(KO_DELETE_PANE, peer)
        wait("the list tail hides when only one tiled pane remains") {
            owner.testModel?.layout.layout.window(first)?.panes == [source] && list.visualListTail.isHidden
        }
        var edits: [KoSchema.Edit] = []
        session.editSelecting = { edits.append($0) }
        button.mouseUp(with: try event(.leftMouseUp, at: end))
        XCTAssertTrue(edits.isEmpty)
        XCTAssertEqual(windows(client).map(\.panes), [[source], [PaneID(number: 4)]])
        XCTAssertEqual(floats(client).map(\.pane), [floating])
        XCTAssertNil(list.paneDrag)
        XCTAssertNil(session.reorder.gesture)
        XCTAssertFalse(driver.visualSidebarDragMonitoring)
    }

    func testTiledMoveGripScrollsToTheListTail() throws {
        let extra = (2...24).map { #",{"name":"w\#($0)","tree":\#(sleep)}"# }.joined()
        let (owner, client) = try shown(#"[{"name":"source","windows":[{"name":"first","tree":{"split":"h","children":[\#(sleep),\#(sleep)]}}\#(extra)]}]"#)
        let first = WindowID(number: 1), source = PaneID(number: 2)
        let session = try XCTUnwrap(owner.testSession)
        let driver = try XCTUnwrap(session.windows[first])
        let grip = try paneGrip(session, source)
        let list = owner.sidebar.list
        owner.sidebar.isCollapsed = false
        owner.window.orderFront(nil)
        owner.window.contentView?.superview?.layoutSubtreeIfNeeded()
        let scroll = list.visualScroll, clip = scroll.contentView
        let last = list.table.rect(ofRow: list.table.numberOfRows - 1)
        let start = grip.convert(NSPoint(x: grip.bounds.midX, y: grip.bounds.midY), to: nil)
        let edge = clip.convert(NSPoint(x: clip.bounds.midX, y: clip.bounds.maxY - 2), to: nil)
        let exit = list.visualFilterControl.convert(NSPoint(x: clip.bounds.midX, y: 10), to: nil)
        let padding = scroll.contentInsets.bottom
        func event(_ type: NSEvent.EventType, _ point: NSPoint) throws -> NSEvent {
            try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: 0,
                windowNumber: owner.window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        }
        func begin() throws {
            grip.mouseDown(with: try event(.leftMouseDown, start))
            grip.mouseDragged(with: try event(.leftMouseDragged, edge))
        }
        clip.scroll(to: NSPoint(x: 0, y: max(0, last.maxY - clip.bounds.height - 78)))
        scroll.reflectScrolledClipView(clip)
        let original = clip.bounds
        XCTAssertTrue(list.visualTailFrame.isEmpty)
        session.springLoadDelay = 0.01
        try begin()
        XCTAssertTrue(driver.visualSidebarScrolling)
        NSApp.sendEvent(try event(.leftMouseUp, edge))
        XCTAssertFalse(driver.visualSidebarScrolling)
        XCTAssertNil(list.paneDrag)
        XCTAssertEqual(clip.bounds, original)
        XCTAssertEqual(owner.shownWindow, first)

        try begin()
        let scroller = try XCTUnwrap(scroll.verticalScroller)
        let track = scroller.convert(NSPoint(x: scroller.bounds.midX, y: scroller.bounds.maxY - 2), to: nil)
        NSApp.sendEvent(try event(.leftMouseDragged, track))
        XCTAssertFalse(driver.visualSidebarScrolling)
        XCTAssertNotEqual(list.paneDrag?.target, .newWindow)
        NSApp.sendEvent(try event(.leftMouseUp, track))

        try begin()
        XCTAssertEqual(clip.bounds, original)
        XCTAssertEqual(list.table.rect(ofRow: list.table.numberOfRows - 1), last)
        XCTAssertEqual(scroll.contentInsets.bottom, list.metrics.filterHeight)
        XCTAssertTrue(driver.visualSidebarScrolling)
        XCTAssertFalse(driver.visualSpringScheduled)
        wait("the still pointer scrolls the rows") { clip.bounds.minY > original.minY }
        NSApp.sendEvent(try event(.leftMouseDragged, exit))
        XCTAssertFalse(driver.visualSidebarScrolling)
        XCTAssertNotEqual(list.paneDrag?.target, .newWindow)
        XCTAssertEqual(owner.shownWindow, first)
        NSApp.sendEvent(try event(.leftMouseUp, exit))
        XCTAssertNil(list.paneDrag)
        XCTAssertEqual(scroll.contentInsets.bottom, padding)

        try begin()
        XCTAssertTrue(driver.visualSidebarScrolling)
        let current = owner.currentSidebarContent
        let target = try XCTUnwrap(current.target)
        let foreign = SessionMenuRow.Target(place: UUID(), instance: target.instance, session: target.session)
        list.show(.current(.init(target: foreign, snapshot: current.snapshot, scope: current.scope, projection: current.projection)))
        let afterLoss = clip.bounds.origin
        wait("the timer stops after loss of scope") { !driver.visualSidebarScrolling }
        XCTAssertEqual(clip.bounds.origin, afterLoss)
        NSApp.sendEvent(try event(.leftMouseUp, edge))
        XCTAssertEqual(owner.shownWindow, first)
        owner.refreshSidebar()
        owner.window.contentView?.superview?.layoutSubtreeIfNeeded()
        clip.scroll(to: original.origin)
        scroll.reflectScrolledClipView(clip)

        try begin()
        wait("part of the list tail enters under the still pointer") {
            let height = list.visualTailFrame.height
            return height > 2 && height < list.metrics.filterHeight && list.paneDrag?.target == .newWindow
        }
        XCTAssertFalse(driver.visualSpringScheduled)
        wait("one full drop row is visible and scrolling stops") { !driver.visualSidebarScrolling }
        XCTAssertEqual(list.visualTailFrame.height, list.metrics.filterHeight, accuracy: 1)
        XCTAssertEqual(owner.shownWindow, first)
        let cancel = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: edge, modifierFlags: [], timestamp: 0,
            windowNumber: owner.window.windowNumber, context: nil, characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}", isARepeat: false, keyCode: 53))
        let extendedEnd = clip.bounds.minY
        NSApp.sendEvent(cancel)
        XCTAssertFalse(driver.visualSidebarScrolling)
        XCTAssertTrue(list.visualListTail.isHidden)
        XCTAssertLessThan(clip.bounds.minY, extendedEnd)
        XCTAssertEqual(list.visualTailFrame.height, padding, accuracy: 1)

        let pid = try XCTUnwrap(client.model().pane(source)?.pid)
        try begin()
        wait("the end is offered again") { list.paneDrag?.target == .newWindow && !driver.visualSidebarScrolling }
        NSApp.sendEvent(try event(.leftMouseUp, edge))
        wait("the dropped pane receives focus") { owner.testModel?.selection.pane == source && owner.shownWindow == WindowID(number: 25) }
        XCTAssertEqual(try client.model().pane(source)?.pid, pid)
        XCTAssertNil(list.paneDrag)
        XCTAssertFalse(driver.visualSidebarScrolling)
    }

    func testSidebarTailKeepsLegacyGutterAndRechecksAStillPointer() async throws {
        let extra = (2...12).map { #",{"name":"w\#($0)","tree":\#(sleep)}"# }.joined()
        let dir = try stateDir()
        try FileManager.default.createDirectory(atPath: dir + "/.config/ko", withIntermediateDirectories: true)
        try "runtimes:\n  deb: {command: {}}\n".write(toFile: dir + "/.config/ko/config.yaml", atomically: true, encoding: .utf8)
        _ = try server(at: dir, environment: ["KO_RUNTIME_COMMAND_KIND": "1"])
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"source","windows":[{"name":"first","tree":{"split":"h","children":[\#(sleep),\#(sleep)]}}\#(extra)]}]}}"#, dir: dir)
        let owner = try owner(dir)
        await waitAsync("the owner shows the layout at its own size") {
            owner.testSession?.windows[WindowID(number: 1)]?.visualGeometryReady == true
                && owner.sidebar.list.runtimeSection.rows.count == 1
        }
        let session = try XCTUnwrap(owner.testSession), source = PaneID(number: 2)
        let driver = try XCTUnwrap(session.windows[WindowID(number: 1)])
        let grip = try paneGrip(session, source)
        let list = owner.sidebar.list, scroll = list.visualScroll, clip = scroll.contentView
        let runtime = list.runtimeSection
        let wasCollapsed = runtime.collapsed
        defer { runtime.collapsed = wasCollapsed }
        owner.sidebar.isCollapsed = false
        owner.window.orderFront(nil)
        scroll.scrollerStyle = .legacy
        let root = try XCTUnwrap(owner.window.contentView?.superview)
        root.layoutSubtreeIfNeeded()
        runtime.collapsed = false
        list.layoutSubtreeIfNeeded()
        let expandedHeight = runtime.frame.height
        runtime.collapsed = true
        list.layoutSubtreeIfNeeded()
        let runtimeDelta = expandedHeight - runtime.frame.height
        XCTAssertGreaterThan(runtimeDelta + 10, 24)
        let last = list.table.rect(ofRow: list.table.numberOfRows - 1)
        var frame = owner.window.frame
        let free = (scroll.contentInsets.bottom + list.metrics.filterHeight) / 2
        let delta = last.maxY + free - clip.bounds.height
        frame.origin.y -= delta
        frame.size.height += delta
        owner.window.setFrame(frame, display: true)
        root.layoutSubtreeIfNeeded()
        let viewport = clip.frame, first = list.table.rect(ofRow: 0)
        XCTAssertEqual(list.visualTailFrame.height, free, accuracy: 1)
        XCTAssertEqual(clip.bounds.minY, 0, accuracy: 1)
        XCTAssertEqual(viewport.width, scroll.bounds.width)
        XCTAssertTrue(scroll.autohidesScrollers)
        XCTAssertTrue(scroll.hasVerticalScroller)
        let start = grip.convert(NSPoint(x: grip.bounds.midX, y: grip.bounds.midY), to: nil)
        let point = clip.convert(NSPoint(x: clip.bounds.midX, y: clip.bounds.maxY - runtimeDelta - 10), to: nil)
        func event(_ type: NSEvent.EventType, _ point: NSPoint) throws -> NSEvent {
            try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: 0,
                windowNumber: owner.window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        }
        session.springLoadDelay = 60
        grip.mouseDown(with: try event(.leftMouseDown, start))
        grip.mouseDragged(with: try event(.leftMouseDragged, point))
        XCTAssertEqual(clip.frame, viewport)
        XCTAssertEqual(list.table.rect(ofRow: 0), first)
        XCTAssertEqual(clip.bounds.minY, 0, accuracy: 1)
        XCTAssertEqual(scroll.contentInsets.bottom, list.metrics.filterHeight)
        XCTAssertFalse(driver.visualSidebarScrolling)
        XCTAssertNotEqual(list.paneDrag?.target, .newWindow)

        runtime.collapsed = false
        list.layoutSubtreeIfNeeded()
        XCTAssertEqual(clip.frame.height, viewport.height - runtimeDelta, accuracy: 1)
        XCTAssertEqual(clip.bounds.maxY - clip.convert(point, from: nil).y, 10, accuracy: 1)
        XCTAssertTrue(driver.visualPaneDragging)
        await waitAsync("the smaller viewport scrolls to the full tail under the still pointer") {
            list.paneDrag?.target == .newWindow && !driver.visualSidebarScrolling
        }
        XCTAssertGreaterThan(clip.bounds.minY, 0)
        XCTAssertEqual(list.visualTailFrame.height, list.metrics.filterHeight, accuracy: 1)
        XCTAssertFalse(driver.visualSpringScheduled)
        runtime.collapsed = true
        list.layoutSubtreeIfNeeded()
        await waitAsync("the larger viewport clears the hover without another drag event") {
            list.paneDrag?.target != .newWindow && !driver.visualSidebarScrolling
        }
        NSApp.sendEvent(try event(.leftMouseUp, point))
        XCTAssertNil(list.paneDrag)
        XCTAssertEqual(clip.frame, viewport)
        XCTAssertEqual(list.table.rect(ofRow: 0), first)
        XCTAssertTrue(scroll.autohidesScrollers)
        XCTAssertTrue(scroll.hasVerticalScroller)
    }

    func testPaneDragKeepsArrivalWhileHoveringAndRefusesItsSource() throws {
        let (owner, client) = try shown(#"[{"name":"s","windows":[{"name":"a","tree":{"split":"h","children":[\#(sleep),\#(sleep)]}},{"name":"b","tree":\#(sleep)},{"name":"c","tree":\#(sleep)}]}]"#)
        let session = try XCTUnwrap(owner.testSession)
        let source = PaneID(number: 2), first = WindowID(number: 1), second = WindowID(number: 2), third = WindowID(number: 3)
        let driver = try XCTUnwrap(session.windows[first])
        owner.sidebar.isCollapsed = false
        owner.window.contentView?.superview?.layoutSubtreeIfNeeded()
        let chrome = try XCTUnwrap(driver.visualChromes.first { $0.pane == source })
        let start = chrome.convert(CGPoint(x: chrome.bounds.midX, y: 12), to: nil)
        let ownEdge = chrome.convert(CGPoint(x: chrome.bounds.maxX - 4, y: chrome.bounds.midY), to: nil)
        func event(_ type: NSEvent.EventType, _ point: CGPoint, _ flags: NSEvent.ModifierFlags = []) throws -> NSEvent {
            try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: flags, timestamp: 0,
                windowNumber: owner.window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        }
        func row(_ window: WindowID) throws -> CGPoint {
            let list = owner.sidebar.list
            let index = try XCTUnwrap(list.visualEntries.firstIndex { if case .pane(_, let row) = $0 { row.root == window } else { false } })
            let rect = list.table.rect(ofRow: index)
            return list.table.convert(CGPoint(x: rect.midX, y: rect.midY), to: nil)
        }
        let layout = try client.model().layout.layout, history = owner.testHistory
        var edits: [KoSchema.Edit] = []
        let submit = session.editSelecting
        session.editSelecting = { edits.append($0); submit($0) }
        session.springLoadDelay = 60
        for flags in [NSEvent.ModifierFlags(), .option] {
            try driver.beginDrag(source, event(.leftMouseDown, start, flags))
            try driver.continueDrag(event(.leftMouseDragged, row(third), flags))
            try driver.continueDrag(event(.leftMouseDragged, ownEdge, flags))
            try driver.continueDrag(event(.leftMouseUp, ownEdge, flags))
            XCTAssertTrue(edits.isEmpty)
            XCTAssertEqual(try client.model().layout.layout, layout)
            XCTAssertEqual(owner.testHistory, history)
        }
        session.springLoadDelay = 0.01
        try driver.beginDrag(source, event(.leftMouseDown, start))
        try driver.continueDrag(event(.leftMouseDragged, row(second)))
        wait("B is spring-loaded from A") { owner.shownWindow == second }
        session.springLoadDelay = 60
        try driver.continueDrag(event(.leftMouseDragged, row(third)))
        XCTAssertTrue(session.springLoading)
        _ = try client.edit(.renameWindow(.init(name: "refreshed", window: third)))
        wait("the refresh arrives while C is hovered") { owner.testModel?.layout.layout.window(third)?.name == "refreshed" }
        XCTAssertEqual(owner.shownWindow, second)
        let destination = try XCTUnwrap(session.windows[second]?.visualChromes.first)
        let point = destination.convert(CGPoint(x: destination.bounds.width * 0.82, y: destination.bounds.midY), to: nil)
        try driver.continueDrag(event(.leftMouseDragged, point))
        XCTAssertFalse(driver.visualSpringScheduled)
        try driver.continueDrag(event(.leftMouseUp, point))
        XCTAssertEqual(edits, [.dock(.init(edge: .right, pane: source, target: PaneID(number: 3)))])
        wait("the pane arrives in B, not A's hidden layout") { owner.shownWindow == second && owner.testModel?.layout.layout.window(second)?.panes.contains(source) == true && owner.testNavigationIdle }
    }

    func testPaneDragArrivalInvalidationReleasesInputAndClaim() throws {
        let (owner, client) = try shown(#"[{"name":"s","windows":[{"name":"a","tree":{"split":"h","children":[\#(sleep),\#(sleep)]}},{"name":"b","tree":{"split":"h","children":[\#(sleep),\#(sleep)]}}]}]"#)
        let session = try XCTUnwrap(owner.testSession)
        let source = PaneID(number: 2), first = WindowID(number: 1), second = WindowID(number: 2)
        let driver = try XCTUnwrap(session.windows[first])
        owner.sidebar.isCollapsed = false
        owner.window.contentView?.superview?.layoutSubtreeIfNeeded()
        session.springLoadDelay = 0.01
        func event(_ type: NSEvent.EventType, _ point: CGPoint) throws -> NSEvent {
            try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: 0,
                windowNumber: owner.window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        }
        func begin() throws {
            let chrome = try XCTUnwrap(driver.visualChromes.first { $0.pane == source })
            let start = chrome.convert(CGPoint(x: chrome.bounds.midX, y: 12), to: nil)
            let list = owner.sidebar.list
            let index = try XCTUnwrap(list.visualEntries.firstIndex { if case .pane(_, let row) = $0 { row.root == second } else { false } })
            let rect = list.table.rect(ofRow: index)
            let row = list.table.convert(CGPoint(x: rect.midX, y: rect.midY), to: nil)
            try driver.beginDrag(source, event(.leftMouseDown, start))
            try driver.continueDrag(event(.leftMouseDragged, row))
            wait("the arrival is shown before invalidation") { owner.shownWindow == second }
            XCTAssertTrue(driver.visualSidebarDragMonitoring)
        }
        let dragged = try XCTUnwrap(session.pane(source))
        try begin()
        let zoomed = try client.edit(.toggleZoom(.init(pane: PaneID(number: 3))))
        let zoomedModel = try client.model()
        owner.testModel = zoomedModel
        session.update(zoomed.snapshot.layout.openSessions, shown: second, selected: zoomedModel.selection.pane, marks: zoomedModel.runtimeMarks)
        XCTAssertEqual(owner.shownWindow, first)
        XCTAssertFalse(driver.visualSidebarDragMonitoring)
        XCTAssertTrue(session.pane(source) === dragged)
        XCTAssertNil(session.reorder.gesture)
        try assertPaneClick(owner, PaneID(number: 1))
        _ = try client.edit(.toggleZoom(.init(pane: PaneID(number: 3))))
        ownerCaughtUp(owner, client)
        try begin()
        let moved = try client.edit(.dock(.init(edge: .right, pane: source, target: PaneID(number: 3))))
        let movedModel = try client.model()
        owner.testModel = movedModel
        session.update(moved.snapshot.layout.openSessions, shown: second, selected: movedModel.selection.pane, marks: movedModel.runtimeMarks)
        XCTAssertEqual(owner.shownWindow, first)
        XCTAssertFalse(driver.visualSidebarDragMonitoring)
        let destination = try XCTUnwrap(session.windows[second])
        XCTAssertTrue(destination.displayedPanes.contains { $0 === dragged })
        XCTAssertTrue(session.pane(source) === dragged)
        XCTAssertEqual(destination.subviews.compactMap { $0 as? PaneView }.filter { $0.pane == source }.count, 1)
        XCTAssertNil(session.reorder.gesture)
        try assertPaneClick(owner, PaneID(number: 1))
    }

    func testPaneDragRevalidatesAHoveredWindowThatZoomsBeforeTheDelay() throws {
        let (owner, client) = try shown(#"[{"name":"s","windows":[{"name":"a","tree":\#(sleep)},{"name":"b","tree":{"split":"h","children":[\#(sleep),\#(sleep)]}}]}]"#)
        let session = try XCTUnwrap(owner.testSession)
        let source = PaneID(number: 1), first = WindowID(number: 1), second = WindowID(number: 2)
        owner.sidebar.isCollapsed = false
        owner.window.contentView?.superview?.layoutSubtreeIfNeeded()
        let driver = try XCTUnwrap(session.windows[first])
        let chrome = try XCTUnwrap(driver.visualChromes.first { $0.pane == source })
        let start = chrome.convert(CGPoint(x: chrome.bounds.midX, y: 12), to: nil)
        let list = owner.sidebar.list
        let index = try XCTUnwrap(list.visualEntries.firstIndex { if case .pane(_, let row) = $0 { row.root == second } else { false } })
        let rect = list.table.rect(ofRow: index)
        let row = list.table.convert(CGPoint(x: rect.midX, y: rect.midY), to: nil)
        func event(_ type: NSEvent.EventType, _ point: CGPoint) throws -> NSEvent {
            try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: 0,
                windowNumber: owner.window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        }
        session.springLoadDelay = 0.01
        try driver.beginDrag(source, event(.leftMouseDown, start))
        try driver.continueDrag(event(.leftMouseDragged, row))
        XCTAssertTrue(driver.visualSpringScheduled)
        let edited = try client.edit(.toggleZoom(.init(pane: PaneID(number: 2))))
        let sessionZoomed = session.zoomed, sidebarZoomed = list.zoomed
        defer { session.zoomed = sessionZoomed; list.zoomed = sidebarZoomed; driver.cancelDrag() }
        session.zoomed = { edited.snapshot.layout.window($0)?.effectiveZoom != nil }
        list.zoomed = session.zoomed
        session.update(edited.snapshot.layout.openSessions, shown: first, selected: source, marks: [:])
        XCTAssertFalse(driver.visualSpringScheduled)
        XCTAssertTrue(driver.visualSidebarDragMonitoring)
        XCTAssertEqual(owner.sidebar.paneDrop(at: row, source: source).place, .refuses)
        XCTAssertEqual(owner.shownWindow, first)
        XCTAssertTrue(driver.visualSidebarDragMonitoring)
        XCTAssertNil(list.paneDrag?.target)
        XCTAssertEqual(owner.sidebar.paneDrop(at: row, source: source).place, .refuses)
    }

    func testPaneDragArrivalRejectsCentreAcceptsWindowEdgeAndClosesEmptySource() throws {
        let (owner, client) = try shown(#"[{"name":"s","windows":[{"name":"a","tree":\#(sleep)},{"name":"b","tree":\#(sleep)},{"name":"zoomed","tree":{"split":"h","children":[\#(sleep),\#(sleep)]}}]},{"name":"other","windows":[{"name":"other","tree":\#(sleep)}]}]"#)
        let session = try XCTUnwrap(owner.testSession)
        let source = PaneID(number: 1), target = PaneID(number: 2), first = WindowID(number: 1), second = WindowID(number: 2)
        _ = try client.edit(.toggleZoom(.init(pane: PaneID(number: 3))))
        ownerCaughtUp(owner, client)
        owner.sidebar.isCollapsed = false
        owner.window.contentView?.superview?.layoutSubtreeIfNeeded()
        let driver = try XCTUnwrap(session.windows[first])
        let chrome = try XCTUnwrap(driver.visualChromes.first { $0.pane == source })
        let start = chrome.convert(CGPoint(x: chrome.bounds.midX, y: 12), to: nil)
        func event(_ type: NSEvent.EventType, _ point: CGPoint) throws -> NSEvent {
            try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: 0,
                windowNumber: owner.window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        }
        func row(_ window: WindowID) throws -> CGPoint {
            let list = owner.sidebar.list
            let index = try XCTUnwrap(list.visualEntries.firstIndex { if case .pane(_, let row) = $0 { row.root == window } else { false } })
            let rect = list.table.rect(ofRow: index)
            return list.table.convert(CGPoint(x: rect.midX, y: rect.midY), to: nil)
        }
        owner.sidebarContents = { owner in
            let current = owner.currentSidebarContent
            guard let snapshot = current.snapshot, let selected = current.target else { return .current(current) }
            let sections = snapshot.sessions.compactMap { nodes -> SessionSection? in
                guard let windows = owner.testModel?.layout.layout.openSessions.first(where: { $0.id == nodes.id })?.windows,
                      let window = windows.first else { return nil }
                return SessionSection(target: .init(place: selected.place, instance: selected.instance, session: nodes.id), name: nodes.name, place: .local,
                    presence: nodes.id == selected.session ? .selected : .unshown, snapshot: snapshot,
                    scope: .init(session: nodes.id, presentation: .selected(window: window.id, pane: snapshot.client), windows: windows.map(\.id)), projection: current.projection)
            }
            return .sections([.local(selected.place, .ready, sections)])
        }
        owner.refreshSidebar()
        owner.sidebar.list.layoutSubtreeIfNeeded()
        for refused in [first, WindowID(number: 3), WindowID(number: 4)] {
            XCTAssertEqual(try owner.sidebar.paneDrop(at: row(refused), source: source).place, .refuses)
        }
        let list = owner.sidebar.list
        let head = try XCTUnwrap(list.visualEntries.firstIndex { if case .session(let header) = $0 { header.target != list.visualTarget } else { false } })
        let headRect = list.table.rect(ofRow: head)
        XCTAssertEqual(owner.sidebar.paneDrop(at: list.table.convert(CGPoint(x: headRect.midX, y: headRect.midY), to: nil), source: source).place, .refuses)
        session.springLoadDelay = 0.01
        let history = owner.testHistory
        var edits: [KoSchema.Edit] = []
        let submit = session.editSelecting
        session.editSelecting = { edits.append($0); submit($0) }
        for centre in [true, false] {
            try driver.beginDrag(source, event(.leftMouseDown, start))
            try driver.continueDrag(event(.leftMouseDragged, row(second)))
            wait("the other window spring-loads") { owner.shownWindow == second }
            let destination = try XCTUnwrap(session.windows[second])
            let targetChrome = try XCTUnwrap(destination.visualChromes.first { $0.pane == target })
            let end = targetChrome.convert(CGPoint(x: centre ? targetChrome.bounds.midX : targetChrome.bounds.maxX - 4, y: targetChrome.bounds.midY), to: nil)
            try driver.continueDrag(event(.leftMouseDragged, end))
            try driver.continueDrag(event(.leftMouseUp, end))
            if centre {
                XCTAssertTrue(edits.isEmpty)
                XCTAssertEqual(owner.shownWindow, first)
                XCTAssertEqual(owner.testHistory, history)
            }
        }
        XCTAssertEqual(edits, [.dockWindow(.init(edge: .right, pane: source, window: second))])
        wait("the sole pane moves and its window closes") { self.windows(client).count == 3 && owner.testModel?.selection.pane == source && owner.testNavigationIdle }
        XCTAssertFalse(windows(client).contains { $0.id == first })
        XCTAssertEqual(owner.shownWindow, second)
        XCTAssertNil(owner.window.attachedSheet)
    }

    func testFloatMoveReleasedOverSidebarCommits() throws {
        let (owner, client) = try shown(#"[{"name":"s","windows":[{"name":"w","tree":{"split":"h","children":[\#(sleep),\#(sleep)]}}]}]"#)
        let session = try XCTUnwrap(owner.testSession)
        let pane = PaneID(number: 2)
        session.paneCommand(.float, pane)
        wait("the float is ready") { session.pane(pane)?.window is FloatWindow && !session.editing() }
        owner.sidebar.isCollapsed = false
        owner.window.contentView?.superview?.layoutSubtreeIfNeeded()
        let host = try XCTUnwrap(session.pane(pane)?.window as? FloatWindow)
        let driver = try XCTUnwrap(session.floatLayer(of: pane))
        let start = host.convertPoint(toScreen: host.content.convert(CGPoint(x: host.content.chrome.midX, y: host.content.chrome.minY + 12), to: nil))
        let end = owner.window.convertPoint(toScreen: owner.sidebar.list.convert(CGPoint(x: owner.sidebar.list.bounds.midX, y: owner.sidebar.list.bounds.midY), to: nil))
        func event(_ type: NSEvent.EventType, _ screen: CGPoint) throws -> NSEvent {
            try XCTUnwrap(NSEvent.mouseEvent(with: type, location: host.convertPoint(fromScreen: screen), modifierFlags: [], timestamp: 0,
                windowNumber: host.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        }
        let submit = session.edit
        var edits: [KoSchema.Edit] = []
        session.edit = { edit, key in edits.append(edit); submit(edit, key) }
        driver.beginDrag(pane, try event(.leftMouseDown, start))
        driver.continueDrag(try event(.leftMouseDragged, end))
        let released = host.frame
        driver.continueDrag(try event(.leftMouseUp, end))
        wait("the move settles") { !session.editing() }
        XCTAssertEqual(edits.count, 1)
        guard case .float? = edits.first else { return XCTFail("a float move sends a float edit") }
        XCTAssertEqual(host.frame, released)
        XCTAssertEqual(floats(client).map(\.pane), [pane])
    }

    func testGripReleaseOnChromeCancels() throws {
        let (owner, client) = try shown(#"[{"name":"s","windows":[{"name":"w","tree":{"split":"h","children":[\#(sleep),\#(sleep)]}}]}]"#)
        let session = try XCTUnwrap(owner.testSession)
        let terminal = try XCTUnwrap(session.windows[WindowID(number: 1)])
        let source = PaneID(number: 1)
        let chrome = try XCTUnwrap(terminal.visualChromes.first { $0.pane == source })
        let start = chrome.convert(CGPoint(x: chrome.bounds.midX, y: 12), to: nil)
        var edits: [KoSchema.Edit] = []
        session.edit = { edit, _ in edits.append(edit) }
        session.editSelecting = { edits.append($0) }
        func event(_ type: NSEvent.EventType, _ point: CGPoint, _ flags: NSEvent.ModifierFlags) throws -> NSEvent {
            try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: flags, timestamp: 0,
                windowNumber: owner.window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        }
        for mode in 0..<3 {
            owner.sidebar.isCollapsed = mode != 0
            if mode == 2 { owner.sidebar.focusSidebar(nil); XCTAssertTrue(owner.sidebar.isFloating) }
            owner.window.contentView?.superview?.layoutSubtreeIfNeeded()
            owner.sidebar.viewDidLayout()
            let target: NSView = mode == 1 ? owner.sidebar.tabs : owner.sidebar.list
            let end = target.convert(CGPoint(x: target.bounds.midX, y: target.bounds.midY), to: nil)
            for flags in [NSEvent.ModifierFlags(), .option] {
                terminal.beginDrag(source, try event(.leftMouseDown, start, flags))
                terminal.continueDrag(try event(.leftMouseDragged, end, flags))
                terminal.continueDrag(try event(.leftMouseUp, end, flags))
                XCTAssertTrue(edits.isEmpty, "a grip release on chrome sends no edit")
            }
        }
        XCTAssertTrue(floats(client).isEmpty)
    }

    func testADroppedPaneSwapsOrDocks() throws {
        let (owner, client) = try shown(#"[{"name":"s","windows":[{"name":"w","tree":{"split":"h","children":[\#(sleep),\#(sleep),\#(sleep)]}}]}]"#)
        let session = try XCTUnwrap(owner.testSession)
        session.edit(.swap(KoSchema.EditSwap(other: PaneID(number: 3), pane: PaneID(number: 1))), nil)
        wait("swapped") { self.panes(client).map(\.id.number) == [3, 2, 1] }
        session.edit(.dock(KoSchema.EditDock(edge: .bottom, pane: PaneID(number: 1), target: PaneID(number: 3))), nil)
        wait("docked below the third") {
            let panes = self.panes(client)
            guard let one = panes.first(where: { $0.id.number == 1 }), let three = panes.first(where: { $0.id.number == 3 }) else { return false }
            return panes.count == 3 && one.geometry.x == three.geometry.x && one.geometry.y > three.geometry.y
        }
    }

    func testNewWindowDoesNotOverrideALaterSelection() throws {
        let (owner, client) = try shown(#"[{"name":"s","windows":[{"name":"w","tree":\#(sleep)}]}]"#)
        let gate = DispatchSemaphore(value: 0)
        let entered = Latch()
        owner.testEditor { edit in
            entered.set()
            guard gate.wait(timeout: .now() + 5) == .success else { throw CocoaError(.userCancelled) }
            return try client.edit(edit)
        }
        owner.newWindow()
        wait("the creation edit is held") { entered.isSet }
        let selected = owner.testSelectedEvents
        let first = WindowID(number: 1)
        owner.perform(.selectWindow(SessionID(number: 1), first))
        wait("the later selection settles") { owner.testSelectedEvents > selected && owner.testNavigationIdle }
        gate.signal()
        wait("the window is created and navigation settles") { owner.navigation.windows.count == 2 && !owner.testEditing && owner.testNavigationIdle }
        XCTAssertEqual(owner.navigation.window, first)
    }

    func testANewWindowAndANewSessionAreSelected() throws {
        let (owner, client) = try shown(#"[{"name":"s","windows":[{"name":"w","tree":\#(sleep)}]}]"#)
        owner.newWindow()
        wait("the new window is selected") { owner.navigation.windows.count == 2 && owner.navigation.window == owner.navigation.windows.last?.id }
        var result: String?? = .none
        owner.createSession("other") { result = .some($0) }
        wait("the new session is selected") { owner.navigation.session.flatMap { id in owner.navigation.sessions.first { $0.id == id }?.name } == "other" }
        wait("the result") { result != nil }
        XCTAssertEqual(result, .some(nil))
        _ = try client.edit(.renameSession(.init(name: "renamed", session: try XCTUnwrap(owner.navigation.session))))
        wait("renamed") { (try? client.model())?.layout.layout.openSessions.last?.name == "renamed" }
    }

    func testAnOptionClickOnTheTabPlusRunsKoaInAWindowAfterTheCurrentOne() throws {
        let bin = try stateDir()
        try "#!/bin/sh\nexec /bin/sleep 60\n".write(toFile: bin + "/koa", atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: bin + "/koa")
        let (owner, client) = try shown(#"[{"name":"s","windows":[{"name":"a","tree":\#(sleep)},{"name":"b","tree":\#(sleep)}]}]"#,
                                        environment: ["PATH": bin + ":/usr/bin:/bin"])
        let first = try XCTUnwrap(owner.navigation.windows.first?.id)
        owner.selectWindow(.number(1))
        wait("the first window is selected") { owner.navigation.window == first }
        let option = try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseUp, location: .zero, modifierFlags: .option, timestamp: ProcessInfo.processInfo.systemUptime,
                                                      windowNumber: owner.window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 0))
        NSApp.postEvent(option, atStart: true)
        _ = NSApp.nextEvent(matching: .leftMouseUp, until: Date(timeIntervalSinceNow: 1), inMode: .default, dequeue: true)
        XCTAssertEqual(NSApp.currentEvent?.modifierFlags.contains(.option), true, "AppKit's current event is the click")
        owner.sidebar.tabs.addWindow.performClick(nil)
        wait("the agent window is second and selected") {
            owner.navigation.windows.count == 3 && owner.navigation.window == owner.navigation.windows[1].id && owner.navigation.windows[1].id != first
        }
        let agent = try XCTUnwrap(windows(client).first { $0.id == owner.navigation.windows[1].id }?.panes.first)
        XCTAssertEqual((try client.model()).panes.first { $0.id == agent }?.command, ["koa"], "the server runs koa by name through the login shell")
        XCTAssertEqual(windows(client).first { $0.id == owner.navigation.windows[1].id }?.name, "koa", "the server names the agent's window")
    }

    func testAReorderHoldsItsOrderUntilTheLayoutShowsIt() throws {
        let (owner, client) = try shown(#"[{"name":"a","windows":[{"name":"first","tree":\#(sleep)},{"name":"second","tree":\#(sleep)}]}]"#)
        let session = try XCTUnwrap(owner.navigation.session)
        let windows = owner.navigation.windows.map(\.id)
        owner.sidebar.list.move(try XCTUnwrap(owner.sidebar.list.visualTarget), .window(session, windows[1], relativeTo: windows[0], .before))
        XCTAssertNotNil(owner.reorder.state.pending, "the drop shows its order at once")
        wait("the server's order") { (try? client.model())?.layout.layout.openSessions.first?.windows.map(\.name) == ["second", "first"] }
        wait("the order settled") { owner.reorder.state.pending == nil }
        XCTAssertEqual(owner.navigation.windows.map(\.id), [windows[1], windows[0]])
    }
}
