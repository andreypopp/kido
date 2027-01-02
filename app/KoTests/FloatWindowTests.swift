import AppKit
import KoClient
import KoClientKit
import KoModel
import PaneGeometry
import SidebarFeed
import XCTest
@testable import Kido

@MainActor final class FloatWindowTests: KoTestCase {
    private let sleep = #"{"pane":{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}}"#
    private let child = #"{"pane":{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}},"x":2,"y":2,"cols":20,"rows":6}"#

    private func owner(_ windows: String) throws -> WindowOwner {
        let dir = try server()
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"s",\#(windows)}]}}"#, dir: dir)
        let board = NSPasteboard(name: .init("ko-float-" + UUID().uuidString))
        let owner = privateOwner(host: .local, runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)), start: false)
        owner.connection.testServerDir = dir
        addTeardownBlock { @MainActor in
            owner.close()
            board.releaseGlobally()
        }
        owner.start()
        return owner
    }

    private func shown(_ windows: String) throws -> (WindowOwner, KoClient) {
        let owner = try owner(windows)
        wait("the owner shows the layout at its own size") {
            owner.testBanner.isHidden && owner.testSession?.windows.values.contains { !$0.isHidden && $0.visualGeometryReady } == true
        }
        return (owner, try XCTUnwrap(owner.testClient))
    }

    private func shownAsync(_ windows: String) async throws -> (WindowOwner, KoClient) {
        let owner = try owner(windows)
        await waitAsync("the owner shows the layout at its own size") {
            owner.testBanner.isHidden && owner.testSession?.windows.values.contains { !$0.isHidden && $0.visualGeometryReady } == true
        }
        return (owner, try XCTUnwrap(owner.testClient))
    }

    private func floats(_ client: KoClient) -> [KoSchema.Float] {
        (try? client.model())?.layout.layout.openSessions.first?.floats ?? []
    }

    private func screen(_ view: NSView) throws -> CGRect {
        let window = try XCTUnwrap(view.window)
        return window.convertToScreen(view.convert(view.bounds, to: nil))
    }

    private func mouse(_ type: NSEvent.EventType, _ point: NSPoint, in window: NSWindow, flags: NSEvent.ModifierFlags = []) throws -> NSEvent {
        try XCTUnwrap(NSEvent.mouseEvent(with: type, location: window.convertPoint(fromScreen: point), modifierFlags: flags, timestamp: 0,
                                         windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
    }

    private func floatLayout(border: Bool, tree: String? = nil) -> String {
        let pane = String(sleep.dropFirst(8).dropLast())
        let flag = border ? #","border":true"# : ""
        return #""windows":[{"name":"w","tree":\#(tree ?? sleep)}],"floats":[{"pane":\#(pane),"x":2,"y":2,"cols":20,"rows":6\#(flag)},{"pane":\#(pane),"x":10,"y":4,"cols":20,"rows":6\#(flag)}]"#
    }

    private var twoFloats: String { floatLayout(border: false) }
    private var split: String { #"{"split":"h","children":[\#(sleep),\#(sleep)]}"# }

    // Resizes the float in four steps, as the system's resize does; the top left corner stays.
    private func resize(_ session: SessionView, _ id: PaneID, dw: CGFloat, dh: CGFloat) throws {
        let host = try XCTUnwrap(session.pane(id)?.window)
        let start = host.frame
        for step in 1...4 {
            let part = CGFloat(step) / 4
            host.setFrame(CGRect(x: start.minX, y: start.minY - dh * part, width: start.width + dw * part, height: start.height + dh * part), display: false)
        }
    }

    // Moves the float by `dx`, `dy` screen points (y grows up) in four steps, as the system's drag does.
    private func drag(_ session: SessionView, _ id: PaneID, dx: CGFloat, dy: CGFloat) throws {
        let host = try XCTUnwrap(session.pane(id)?.window)
        let start = host.frame
        for step in 1...4 { host.setFrame(start.offsetBy(dx: dx * CGFloat(step) / 4, dy: dy * CGFloat(step) / 4), display: false) }
    }

    private func dockCenter(_ host: FloatWindow) -> NSPoint {
        host.convertPoint(toScreen: host.dock.convert(CGPoint(x: host.dock.bounds.midX, y: host.dock.bounds.midY), to: nil))
    }

    private func barPoint(_ host: FloatWindow, x: CGFloat? = nil, below: CGFloat = 16) -> NSPoint {
        host.convertPoint(toScreen: NSPoint(x: x ?? host.frame.width / 2, y: host.frame.height - below))
    }

    private func recorded(_ session: SessionView) -> Edits {
        let edits = Edits(), submit = session.edit
        session.edit = { edit, key in
            if case .float(let value) = edit, value.z == nil { edits.floats.append(value) }
            submit(edit, key)
        }
        return edits
    }

    private final class Edits { var floats: [KoSchema.EditFloat] = [] }

    private func float(_ session: SessionView, _ id: PaneID) throws -> FloatWindow {
        try XCTUnwrap(session.pane(id)?.window as? FloatWindow)
    }

    func testSessionFloatSurvivesWindowRemovalAndDocksIntoShownWindow() throws {
        let (owner, client) = try shown(#""windows":[{"name":"w1","tree":\#(split)},{"name":"w2","tree":\#(sleep)}],"floats":[{"pane":{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}},"x":2,"y":2,"cols":20,"rows":6}]"#)
        let session = try XCTUnwrap(owner.testSession)
        let id = try XCTUnwrap(floats(client).first?.pane)
        let pane = try XCTUnwrap(session.pane(id))
        let host = try XCTUnwrap(pane.window as? FloatWindow)
        XCTAssertEqual(host.title, try XCTUnwrap(owner.projection.items[id]).item.rowTitle)
        try client.delete(KO_DELETE_WINDOW, WindowID(number: 1))
        wait("the float stays after its former window closes") {
            session.windows[WindowID(number: 1)] == nil && !session.editing()
        }
        XCTAssertTrue(session.pane(id) === pane)
        XCTAssertTrue(pane.window === host)
        XCTAssertTrue(host.isVisible)
        owner.paneCommand(.float, id)
        wait("the float docks into the shown window") { pane.window === owner.window && !session.editing() }
        XCTAssertTrue(session.pane(id) === pane)
        XCTAssertTrue(try XCTUnwrap(client.model().layout.layout.window(WindowID(number: 2))).panes.contains(id))
    }

    func testDockPaneUsesTheShownWindowAndKeepsThePaneView() throws {
        let (owner, client) = try shown(#""windows":[{"name":"w1","tree":\#(split)},{"name":"w2","tree":\#(sleep)}],"floats":[{"pane":{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}},"x":2,"y":2,"cols":20,"rows":6}]"#)
        let session = try XCTUnwrap(owner.testSession)
        let id = try XCTUnwrap(floats(client).first?.pane)
        let pane = try XCTUnwrap(session.pane(id))
        let target = try XCTUnwrap(client.model().layout.layout.window(WindowID(number: 2))).focus
        owner.perform(.selectWindow(SessionID(number: 1), WindowID(number: 2)))
        wait("the second window is shown") { session.windows[WindowID(number: 2)]?.isHidden == false }
        var edits: [KoSchema.Edit] = []
        owner.testEditor { edit in
            DispatchQueue.main.sync { edits.append(edit) }
            return try client.edit(edit)
        }
        owner.paneCommand(.float, id)
        wait("the float docks into the shown window") { pane.window === owner.window && !session.editing() }
        XCTAssertEqual(edits, [.unfloat(.init(edge: .right, pane: id, target: target))])
        XCTAssertTrue(session.pane(id) === pane)
    }

    func testFloatMovesAndFontChangesSendCellPixelsButLayoutObservationsDoNot() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = try XCTUnwrap(floats(client).first?.pane)
        let original = try XCTUnwrap(session.cellPixels)
        let submit = session.edit
        var sent: [KoSchema.EditFloat] = []
        session.edit = { edit, key in
            if case .float(let value) = edit { sent.append(value) }
            submit(edit, key)
        }
        try drag(session, id, dx: 40, dy: -20)
        wait("the move settles") { !session.editing() }
        XCTAssertEqual(sent.last { $0.x != nil || $0.y != nil }?.cellPx, original)
        sent = []
        XCTAssertTrue(session.changeFont(.increase))
        wait("each float gets the new pixels") { sent.filter { $0.cellPx != nil }.count == 2 && !session.editing() }
        let next = try XCTUnwrap(session.cellPixels)
        XCTAssertNotEqual(next, original)
        XCTAssertEqual(Set(sent.map(\.pane)), Set(floats(client).map(\.pane)))
        XCTAssertTrue(sent.allSatisfy { $0.cellPx == next && $0.cols == nil && $0.rows == nil })
        sent = []
        _ = try client.edit(.float(.init(cellPx: original, pane: id)))
        ownerCaughtUp(owner, client)
        mainQueueDrained()
        XCTAssertTrue(sent.isEmpty)
    }

    func testFloatAndDockKeepKeyboardFocusInThePane() async throws {
        let (owner, _) = try await shownAsync(#""windows":[{"name":"w","tree":\#(split)}]"#)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 1)
        let pane = try XCTUnwrap(session.pane(id))
        let policy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.regular)
        defer { NSApp.setActivationPolicy(policy) }
        NSApp.activate(ignoringOtherApps: true)
        owner.window.makeKeyAndOrderFront(nil)
        owner.window.makeFirstResponder(pane.inputResponder)
        await waitAsync("the tiled pane owns the keyboard") {
            NSApp.isActive && owner.window.isKeyWindow && owner.window.firstResponder === pane.inputResponder
        }
        owner.paneCommand(.float, id)
        await waitAsync("Float Pane makes its window key and its surface first responder") {
            pane.window is FloatWindow && pane.window?.isKeyWindow == true && pane.window?.firstResponder === pane.inputResponder && !session.editing()
        }
        owner.paneCommand(.float, id)
        await waitAsync("Dock Pane makes the main window key and its surface first responder") {
            pane.window === owner.window && owner.window.isKeyWindow && owner.window.firstResponder === pane.inputResponder && !session.editing()
        }
    }

    func testCrossLayerSelectionMovesPaneInputButDoesNotStealSidebarInput() async throws {
        let (owner, client) = try await shownAsync(#""windows":[{"name":"w","tree":\#(split)}]"#)
        let session = try XCTUnwrap(owner.testSession)
        let first = PaneID(number: 1), second = PaneID(number: 2)
        let pane = try XCTUnwrap(session.pane(first))
        let policy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.regular)
        defer { NSApp.setActivationPolicy(policy) }
        NSApp.activate(ignoringOtherApps: true)
        owner.window.makeKeyAndOrderFront(nil)
        await waitAsync("the main window is key") { NSApp.isActive && owner.window.isKeyWindow }
        owner.sidebar.isCollapsed = false
        owner.window.contentView?.layoutSubtreeIfNeeded()
        Sidebar.grantFocus(in: owner.window) { owner.sidebar.list.focus() }
        await waitAsync("the sidebar owns input") { owner.sidebar.list.containsFocus }
        let sidebar = owner.window.firstResponder
        _ = try client.edit(.float(.init(pane: second)))
        _ = try client.select(KO_SELECT_PANE, second)
        await waitAsync("the float selection reaches the layer") {
            owner.testModel?.selection.pane == second && session.floatLayer(of: second)?.active == second
                && session.pane(second)?.window is FloatWindow
        }
        XCTAssertTrue(owner.window.firstResponder === sidebar)
        XCTAssertTrue(owner.sidebar.list.containsFocus)
        XCTAssertTrue(owner.window.isKeyWindow)
        _ = try client.edit(.unfloat(.init(edge: .right, pane: second, target: first)))
        _ = try client.select(KO_SELECT_PANE, first)
        await waitAsync("the tiled selection returns") { owner.testModel?.selection.pane == first && session.pane(second)?.window === owner.window }
        owner.window.makeFirstResponder(pane.inputResponder)
        await waitAsync("the tiled pane owns input") { owner.window.firstResponder === pane.inputResponder }
        _ = try client.edit(.float(.init(pane: second)))
        _ = try client.select(KO_SELECT_PANE, second)
        await waitAsync("the selected float owns input and is key") {
            guard let floating = session.pane(second), let host = floating.window as? FloatWindow else { return false }
            return host.isKeyWindow && host.firstResponder === floating.inputResponder
        }
        try client.delete(KO_DELETE_PANE, second)
        await waitAsync("the main window's focus regains input and is key") {
            owner.testModel?.selection.pane == first && owner.window.isKeyWindow && owner.window.firstResponder === pane.inputResponder
        }
    }

    func testSidebarCommandsNameTheSelectedFloat() throws {
        let (owner, client) = try shown(twoFloats)
        owner.sidebar.focusSidebar(nil)
        for id in [PaneID(number: 2), PaneID(number: 1)] {
            try client.select(KO_SELECT_PANE, id)
            wait("\(id) is selected") { owner.testModel?.selection.pane == id }
            XCTAssertTrue(owner.sidebar.list.containsFocus)
            XCTAssertEqual(owner.sidebar.list.commandTarget()?.pane, id)
        }
    }

    func testSidebarCommandsNameNoPaneForAFloatOfAnotherWindow() throws {
        let (owner, _) = try shown(twoFloats)
        let other = privateOwner(host: .local, connection: owner.connection, runtime: owner.runtime, start: false)
        addTeardownBlock { @MainActor in other.close() }
        other.start()
        wait("the second window connects") { other.testBanner.isHidden && other.testSession?.activePane != nil }
        WindowOwner.reconcileFloats([owner, other])
        XCTAssertEqual(other.sidebar.list.commandTarget()?.pane, PaneID(number: 1))
        try XCTUnwrap(other.testClient).select(KO_SELECT_PANE, PaneID(number: 2))
        wait("the second window selects the float") { other.testModel?.selection.pane == PaneID(number: 2) }
        XCTAssertNil(other.sidebar.list.commandTarget())
    }

    func testFloatAgainRestoresTheLastFrameAndCellSize() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        let view = try XCTUnwrap(session.pane(id))
        session.edit(.float(KoSchema.EditFloat(cols: 31, pane: id, rows: 9)), nil)
        wait("the resize settles") { self.floats(client).first { $0.pane == id }?.cols == 31 && !session.editing() }
        try drag(session, id, dx: 95, dy: -65)
        wait("the move settles") { !session.editing() }
        let frame = try screen(view)
        let geometry = try XCTUnwrap(floats(client).first { $0.pane == id })
        owner.paneCommand(.float, id)
        wait("the pane docks") { view.window === owner.window && !session.editing() }
        var sent: KoSchema.EditFloat?
        owner.testEditor { edit in
            if case .float(let value) = edit, value.pane == id, value.z == nil { DispatchQueue.main.sync { sent = value } }
            return try client.edit(edit)
        }
        owner.paneCommand(.float, id)
        wait("the pane floats again") { view.window is FloatWindow && !session.editing() }
        XCTAssertEqual(sent?.cols, geometry.cols)
        XCTAssertEqual(sent?.rows, geometry.rows)
        XCTAssertEqual(sent?.x, geometry.x)
        XCTAssertEqual(sent?.y, geometry.y)
        XCTAssertEqual(try screen(view), frame)

        owner.paneCommand(.float, id)
        wait("the pane docks again") { view.window === owner.window && !session.editing() }
        _ = try client.edit(.float(KoSchema.EditFloat(cols: 23, pane: id, rows: 7, x: 1, y: 1)))
        wait("an explicit placement floats it") { view.window is FloatWindow && !session.editing() }
        let newer = try screen(view)
        owner.paneCommand(.float, id)
        wait("the new float docks") { view.window === owner.window && !session.editing() }
        owner.paneCommand(.float, id)
        wait("the new frame returns") { view.window is FloatWindow && !session.editing() }
        XCTAssertEqual(sent?.cols, 23)
        XCTAssertEqual(sent?.rows, 7)
        XCTAssertEqual(try screen(view), newer)
    }

    func testFloatAgainMemorySurvivesEvictionAndAdoption() throws {
        let (owner, client) = try shown(twoFloats)
        let source = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2), window = WindowID(number: 1)
        try drag(source, id, dx: 80, dy: -40)
        wait("the move settles") { !source.editing() }
        let geometry = try XCTUnwrap(floats(client).first { $0.pane == id })
        owner.paneCommand(.float, id)
        wait("the float docks") { source.pane(id)?.window === owner.window && !source.editing() }
        try XCTUnwrap(source.windows[window]).evict()
        let destination = SessionView(runtime: source.runtime)
        destination.client = client
        destination.surface = source.surface
        destination.frame = source.frame
        try XCTUnwrap(source.superview).addSubview(destination)
        defer { destination.close() }
        destination.adoptFloats(from: source)
        destination.update(try client.model().layout.layout.openSessions, shown: window, selected: nil, marks: [:])
        destination.show(window)
        let terminal = try XCTUnwrap(destination.floatLayers[SessionID(number: 1)])
        let edit = try XCTUnwrap(terminal.floatAgainEdit(id))
        guard case .float(let value) = edit else { return XCTFail("expected a float edit") }
        XCTAssertEqual(value.cols, geometry.cols)
        XCTAssertEqual(value.rows, geometry.rows)
        XCTAssertEqual(value.x, geometry.x)
        XCTAssertEqual(value.y, geometry.y)
        terminal.editsSettled()
        XCTAssertNotNil(terminal.floatAgainEdit(id), "a failed edit keeps the saved frame")
    }

    func testFloatPaneWithoutMemorySendsNoGeometry() throws {
        let (owner, client) = try shown(floatLayout(border: false, tree: split))
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 1)
        var sent: KoSchema.EditFloat?
        owner.testEditor { edit in
            if case .float(let value) = edit, value.pane == id, value.z == nil { DispatchQueue.main.sync { sent = value } }
            return try client.edit(edit)
        }
        owner.paneCommand(.float, id)
        wait("the pane floats") { session.pane(id)?.window is FloatWindow && !session.editing() }
        let edit = try XCTUnwrap(sent)
        XCTAssertNil(edit.cols)
        XCTAssertNil(edit.rows)
        XCTAssertNil(edit.x)
        XCTAssertNil(edit.y)
    }

    func testAMainWindowResizeKeepsTheLocalScreenOriginThroughAResize() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        let view = try XCTUnwrap(session.pane(id))
        session.edit(.float(KoSchema.EditFloat(pane: id, x: 10)), nil)
        wait("the float is inside the viewport") { !session.editing() }
        try drag(session, id, dx: 40, dy: -40)
        wait("the move settles") { !session.editing() }
        let host = try XCTUnwrap(view.window as? FloatWindow)
        let before = try screen(view)
        let original = try XCTUnwrap(floats(client).first { $0.pane == id })
        guard case .local(let point) = host.position else { return XCTFail("the drag retains its local frame") }
        let oldCols = try XCTUnwrap(client.model().layout.layout.windows.first).cols
        let submit = session.edit
        var floatEdits = 0
        session.edit = { edit, key in
            if case .float = edit { floatEdits += 1 }
            submit(edit, key)
        }
        var frame = owner.window.frame
        frame.size.width -= 160
        owner.window.setFrame(frame, display: true)
        wait("the server receives the smaller room") {
            ((try? client.model().layout.layout.windows.first?.cols) ?? oldCols) < oldCols
        }
        wait("the resize settles") { !session.editing() }
        XCTAssertEqual(try screen(view).origin, before.origin)
        let acknowledged = try XCTUnwrap(floats(client).first { $0.pane == id })
        XCTAssertEqual(acknowledged.x, original.x)
        XCTAssertEqual(acknowledged.y, original.y)
        XCTAssertEqual(acknowledged.cols, original.cols)
        XCTAssertEqual(acknowledged.rows, original.rows)
        XCTAssertEqual(view.bounds.width, CGFloat(acknowledged.cols) * view.cell.width)
        XCTAssertEqual(floatEdits, 0)
        let held = host.frame
        session.edit(.float(KoSchema.EditFloat(pane: PaneID(number: 3), x: 4)), nil)
        wait("the unrelated edit settles") { !session.editing() }
        XCTAssertEqual(host.frame, held)
        if case .local(let sent) = host.position { XCTAssertEqual(sent, point) }
        else { XCTFail("the resize keeps the local screen origin") }
        _ = try client.edit(.float(KoSchema.EditFloat(pane: id, x: 1)))
        wait("the remote move releases the local origin") { host.position == .layout }
    }

    func testAFloatLargerThanThePaneAreaSendsItsRealCells() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        let view = try XCTUnwrap(session.pane(id))
        let size = try XCTUnwrap(client.model().layout.layout.windows.first)
        try resize(session, id, dw: CGFloat(size.cols) * view.cell.width, dh: 0)
        wait("the width is the window's own") { (self.floats(client).first { $0.pane == id }?.cols ?? 0) > size.cols && !session.editing() }
        let sent = try XCTUnwrap(floats(client).first { $0.pane == id })
        XCTAssertEqual(view.bounds.width, CGFloat(sent.cols) * view.cell.width)
    }

    func testASizeBetweenCellsStaysAndSendsItsWholeCells() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        let view = try XCTUnwrap(session.pane(id))
        let host = try float(session, id)
        let width = host.frame.width + 1.5 * view.cell.width
        try resize(session, id, dw: 1.5 * view.cell.width, dh: 0)
        wait("the whole cells reach the server") { self.floats(client).first { $0.pane == id }?.cols == 21 && !session.editing() }
        XCTAssertEqual(host.frame.width, width, accuracy: 1)
    }

    func testAMoveSendsEachNewCellAndNothingInsideOne() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        let cell = try XCTUnwrap(session.pane(id)).cell
        let host = try float(session, id)
        let before = try XCTUnwrap(floats(client).first { $0.pane == id })
        let edits = recorded(session)
        let start = host.frame.origin
        host.setFrameOrigin(NSPoint(x: start.x + 2, y: start.y))
        XCTAssertEqual(edits.floats.count, 0)
        for step in 1...2 { host.setFrameOrigin(NSPoint(x: start.x + CGFloat(step) * cell.width, y: start.y)) }
        XCTAssertEqual(edits.floats.map(\.x), [before.x + 1, before.x + 2])
        XCTAssertEqual(edits.floats.map(\.cols), [before.cols, before.cols])
    }

    func testAFontChangeDoesNotReplaceAWaitingMove() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        let cell = try XCTUnwrap(session.pane(id)).cell
        let host = try float(session, id)
        let before = try XCTUnwrap(floats(client).first { $0.pane == id })
        let gate = DispatchSemaphore(value: 0)
        owner.testEditor { edit in
            _ = gate.wait(timeout: .now() + 5)
            return try client.edit(edit)
        }
        defer { for _ in 0..<8 { gate.signal() } }
        let start = host.frame.origin
        host.setFrameOrigin(NSPoint(x: start.x + cell.width, y: start.y))
        host.setFrameOrigin(NSPoint(x: start.x + 2 * cell.width, y: start.y))
        XCTAssertTrue(session.changeFont(.increase))
        mainQueueDrained()
        for _ in 0..<8 { gate.signal() }
        wait("the edits settle") { !session.editing() }
        XCTAssertEqual(floats(client).first { $0.pane == id }?.x, before.x + 2)
    }

    func testAFrameThatAppKitMovesSendsNothing() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        let host = try float(session, id)
        let visible = try XCTUnwrap(owner.window.screen).visibleFrame
        owner.window.setFrameOrigin(CGPoint(x: visible.maxX - 120, y: owner.window.frame.minY))
        wait("the move of the main window settles") { !session.editing() }
        let edits = recorded(session)
        let cell = try XCTUnwrap(session.cell), start = host.frame.origin
        let from = try XCTUnwrap(floats(client).first { $0.pane == id })
        _ = try client.edit(.float(.init(pane: id, x: 40, y: 2)))
        let asked = CGPoint(x: start.x + CGFloat(40 - from.x) * cell.width, y: start.y - CGFloat(2 - from.y) * cell.height)
        wait("the float follows the layout, and AppKit corrects the frame") { host.position == .layout && host.frame.origin != start && host.frame.origin != asked }
        ownerCaughtUp(owner, client)
        XCTAssertEqual(edits.floats.count, 0)
        XCTAssertEqual(floats(client).first { $0.pane == id }?.x, 40)
    }

    func testAFrameThatAppKitShrinksSendsItsCellsOnce() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        let edits = recorded(session)
        _ = try client.edit(.float(.init(pane: id, rows: 500)))
        wait("the smaller size reaches the server") { (self.floats(client).first { $0.pane == id }?.rows ?? 500) < 500 && !session.editing() }
        ownerCaughtUp(owner, client)
        XCTAssertEqual(edits.floats.count, 1)
        XCTAssertNil(edits.floats.first?.x)
        XCTAssertEqual(edits.floats.first?.rows, floats(client).first { $0.pane == id }?.rows)
    }

    func testAnotherClientsMoveAndResize() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        let host = try float(session, id)
        let cell = try XCTUnwrap(session.pane(id)).cell
        try drag(session, id, dx: 60, dy: -40)
        wait("the move settles") { !session.editing() }
        let frame = host.frame
        _ = try client.edit(.float(.init(cols: 30, pane: id, rows: 9)))
        wait("the float takes the size") { host.frame.width == frame.width + 10 * cell.width }
        XCTAssertEqual(host.frame.minX, frame.minX)
        XCTAssertEqual(host.frame.maxY, frame.maxY)
        _ = try client.edit(.float(.init(pane: id, x: 1, y: 1)))
        wait("the float follows the move") { host.position == .layout && host.frame.minX != frame.minX }
    }

    func testARefusedResizeTakesTheLayoutsSize() throws {
        let (owner, _) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        let host = try float(session, id)
        let cell = try XCTUnwrap(session.pane(id)).cell
        let size = host.frame.size
        owner.testEditor { _ in throw CocoaError(.userCancelled) }
        try resize(session, id, dw: 3 * cell.width, dh: 0)
        wait("the refused edit settles") { !session.editing() && host.frame.size == size }
    }

    func testARefusedDockKeepsTheFrame() throws {
        let (owner, _) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        let host = try float(session, id)
        try drag(session, id, dx: 60, dy: -40)
        wait("the move settles") { !session.editing() }
        let frame = host.frame
        owner.testEditor { _ in throw CocoaError(.userCancelled) }
        let start = dockCenter(host)
        host.sendEvent(try mouse(.leftMouseDown, start, in: host))
        host.sendEvent(try mouse(.leftMouseUp, start, in: host))
        wait("the refused edit settles") { !session.editing() }
        XCTAssertEqual(host.frame, frame)
        guard case .local = host.position else { return XCTFail("the place stays this Mac's") }
    }

    func testAResizeInsideOneCellEndsTheResizeIntent() throws {
        let (owner, _) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        let view = try XCTUnwrap(session.pane(id))
        let host = try float(session, id)
        host.content.viewWillStartLiveResize()
        XCTAssertTrue(view.visualResizeIntent)
        try resize(session, id, dw: 2, dh: 0)
        host.content.viewDidEndLiveResize()
        XCTAssertFalse(view.visualResizeIntent)
        XCTAssertFalse(session.editing())
    }

    func testAFloatTooNarrowForTheDockButtonHidesIt() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        let host = try float(session, id)
        _ = try client.edit(.float(.init(cols: 4, pane: id)))
        wait("the narrow float has no Dock button") { host.dock.isHiddenOrHasHiddenAncestor && !session.editing() }
        XCTAssertLessThan(host.frame.width, 111)
        _ = try client.edit(.float(.init(cols: 30, pane: id)))
        wait("the wide float has it again") { !host.dock.isHiddenOrHasHiddenAncestor }
    }

    func testRedAsksOnTheFloatAndThePaneLives() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let host = try float(session, PaneID(number: 2))
        try XCTUnwrap(host.standardWindowButton(.closeButton)).performClick(nil)
        XCTAssertTrue(owner.preparedAlert?.host === host)
        owner.respondToAlert(.alertSecondButtonReturn)
        XCTAssertTrue(host.isVisible)
        XCTAssertEqual(floats(client).count, 2)
        try XCTUnwrap(owner.window.standardWindowButton(.closeButton)).performClick(nil)
        XCTAssertFalse(owner.window.isVisible)
    }

    func testTheBarHasTheDockButton() throws {
        let (owner, _) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let host = try float(session, PaneID(number: 2))
        XCTAssertEqual(FloatWindow.barHeight, 32)
        XCTAssertTrue(host.dock.window === host)
        XCTAssertTrue(host.dock.isEnabled)
        let title = NSPoint(x: 100, y: host.frame.height - 16)
        let dock = host.dock.convert(CGPoint(x: host.dock.bounds.midX, y: host.dock.bounds.midY), to: nil)
        XCTAssertFalse(host.isMovable)
        wait("AppKit has the drag region") { host.dragsWindow(at: title) != nil }
        XCTAssertEqual(host.dragsWindow(at: title), false)
        XCTAssertEqual(host.dragsWindow(at: dock), false)
    }

    func testAnOptionPressInTheBarStartsTheDockDrag() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        let host = try float(session, id)
        let layer = try XCTUnwrap(session.floatLayer(of: id))
        func press(_ point: NSPoint, flags: NSEvent.ModifierFlags) throws {
            NSApp.postEvent(try mouse(.leftMouseUp, point, in: host, flags: flags), atStart: true)
            host.sendEvent(try mouse(.leftMouseDown, point, in: host, flags: flags))
        }
        host.visualDrag = { _ in }
        try press(barPoint(host), flags: [])
        XCTAssertFalse(layer.visualPaneDragging)
        try press(barPoint(host, below: 2), flags: .option)
        XCTAssertFalse(layer.visualPaneDragging)
        host.sendEvent(try mouse(.leftMouseDown, barPoint(host), in: host, flags: .option))
        XCTAssertTrue(layer.visualPaneDragging)
        XCTAssertTrue(host.dock.isHighlighted)
        NSApp.sendEvent(try mouse(.leftMouseUp, barPoint(host), in: host, flags: .option))
        XCTAssertFalse(layer.visualPaneDragging)
        XCTAssertFalse(host.dock.isHighlighted)
        XCTAssertFalse(session.editing())
        XCTAssertEqual(floats(client).count, 2)
    }

    func testAKeyFloatIsMainAndItsCloseMakesTheMainWindowKey() async throws {
        let (owner, client) = try await shownAsync(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        let host = try float(session, id)
        let policy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.regular)
        defer { NSApp.setActivationPolicy(policy) }
        NSApp.activate(ignoringOtherApps: true)
        owner.window.orderFront(nil)
        host.makeKeyAndOrderFront(nil)
        await waitAsync("the float is key and main") { host.isKeyWindow && host.isMainWindow }
        try client.delete(KO_DELETE_PANE, id)
        await waitAsync("the main window is key") { owner.window.isKeyWindow }
    }

    func testAFloatThatGoesWithItsQuestionOpenGivesTheKeyStateBack() async throws {
        let (owner, client) = try await shownAsync(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        let host = try float(session, id)
        let policy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.regular)
        defer { NSApp.setActivationPolicy(policy) }
        NSApp.activate(ignoringOtherApps: true)
        owner.window.orderFront(nil)
        host.makeKeyAndOrderFront(nil)
        await waitAsync("the float is key") { host.isKeyWindow }
        session.paneCommand(.close, id)
        await waitAsync("the question is key") { host.hostedSheet?.isKeyWindow == true }
        try client.delete(KO_DELETE_PANE, id)
        await waitAsync("the main window is key") { owner.window.isKeyWindow }
    }

    func testAClosedFloatGivesTheKeyStateToTheMainWindowInFront() async throws {
        let (owner, client) = try await shownAsync(twoFloats)
        let other = privateOwner(host: .local, connection: owner.connection, runtime: owner.runtime, start: false)
        addTeardownBlock { @MainActor in other.close() }
        other.start()
        await waitAsync("the second window connects") { other.testBanner.isHidden && other.testSession?.activePane != nil }
        WindowOwner.reconcileFloats([owner, other])
        let id = PaneID(number: 2)
        let host = try float(try XCTUnwrap(owner.testSession), id)
        let policy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.regular)
        defer { NSApp.setActivationPolicy(policy) }
        NSApp.activate(ignoringOtherApps: true)
        other.window.makeKeyAndOrderFront(nil)
        host.makeKeyAndOrderFront(nil)
        await waitAsync("the float is key") { host.isKeyWindow }
        try client.delete(KO_DELETE_PANE, id)
        await waitAsync("the window in front is key") { other.window.isKeyWindow }
    }

    func testAPressInTheBarRaisesTheActiveFloat() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2), other = PaneID(number: 3)
        let host = try float(session, id)
        func top() -> PaneID? { floats(client).max { $0.z < $1.z }?.pane }
        try client.select(KO_SELECT_PANE, id)
        wait("the float is on top") { top() == id && !session.editing() }
        _ = try client.edit(.float(.init(pane: other, z: 2)))
        wait("the other float covers it") { top() == other && session.floatLayer(of: id)?.active == id }
        ownerCaughtUp(owner, client)
        host.visualDrag = { _ in }
        NSApp.postEvent(try mouse(.leftMouseUp, barPoint(host), in: host), atStart: true)
        host.sendEvent(try mouse(.leftMouseDown, barPoint(host), in: host))
        wait("the press raises the float") { top() == id }
    }

    func testFocusOnTheDockButtonBelongsToThePane() throws {
        let (owner, _) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        let host = try float(session, id)
        XCTAssertTrue(host.makeFirstResponder(host.dock))
        XCTAssertTrue(PaneView.owner(host.firstResponder) === session.pane(id))
    }

    func testABorderedFloatMovedPastEachEdgeKeepsItsFrameAndTheOwnersBounds() throws {
        let (owner, client) = try shown(floatLayout(border: true))
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        let view = try XCTUnwrap(session.pane(id))
        let visible = try XCTUnwrap(owner.window.screen).visibleFrame
        owner.window.setFrame(visible.insetBy(dx: visible.width / 8, dy: visible.height / 8), display: false)
        wait("the owner has room around every edge") {
            session.windows.values.contains { !$0.isHidden && $0.visualGeometryReady }
        }
        let layer = try XCTUnwrap(session.floatLayer(of: id))
        let room = PaneLayout(viewport: layer.bounds, cell: view.cell, pixel: 1 / owner.window.backingScaleFactor).client
        for (dx, dy) in [(CGFloat(-3000), CGFloat(0)), (3000, 0), (0, 3000), (0, -3000)] {
            try drag(session, id, dx: dx, dy: dy)
            wait("the edit settles") { !session.editing() }
            let sent = try XCTUnwrap(floats(client).first { $0.pane == id })
            if dx < 0 { XCTAssertEqual(sent.x, 0, "the viewport adds no border padding") }
            if dx > 0 { XCTAssertEqual(sent.x, Int(room.width) - sent.cols) }
            if dy > 0 { XCTAssertEqual(sent.y, 0) }
            if dy < 0 { XCTAssertEqual(sent.y, Int(room.height) - sent.rows) }
            let frame = try screen(view)
            session.edit(.float(KoSchema.EditFloat(pane: PaneID(number: 3), x: 12, y: 4)), nil)
            wait("the owner shows the update") { owner.testModel?.layout.layout.openSessions.first?.floats.first { $0.pane == PaneID(number: 3) }?.x == 12 && !session.editing() }
            XCTAssertEqual(try screen(view), frame, "the bordered float keeps its local frame after the position settled")
            let out = try screen(view)
            let main = owner.window.frame
            XCTAssertTrue(out.minX < main.minX || out.maxX > main.maxX || out.minY < main.minY || out.maxY > main.maxY, "the frame is past an edge of the main window")
            session.edit(.float(KoSchema.EditFloat(pane: id, x: 10, y: 4)), nil)
            wait("back inside") { self.floats(client).first { $0.pane == id }?.x == 10 && !session.editing() }
        }
    }

    func testADelayedMoveEchoAndAWindowResizeKeepTheLatestScreenOrigin() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        let host = try float(session, id)
        let older = try XCTUnwrap(owner.testModel?.layout.layout.openSessions)
        try drag(session, id, dx: 80, dy: -80)
        let origin = host.frame.origin
        session.update(older, shown: try client.model().selection.window, selected: id, marks: [:])
        XCTAssertEqual(host.frame.origin, origin)
        var frame = owner.window.frame
        frame.size.width -= 160
        owner.window.setFrame(frame, display: true)
        wait("the smaller room and completed move are acknowledged") {
            ((try? client.model().layout.layout.windows.first?.cols) ?? older[0].windows[0].cols) < older[0].windows[0].cols
                && self.floats(client).first { $0.pane == id }?.x != older[0].floats.first { $0.pane == id }?.x
                && !session.editing()
        }
        XCTAssertEqual(host.frame.origin, origin)
        session.edit(.float(KoSchema.EditFloat(pane: PaneID(number: 3), x: 4)), nil)
        wait("an unrelated update settles") { !session.editing() }
        XCTAssertEqual(host.frame.origin, origin)
    }

    func testADragPastTheEdgeKeepsItsLocalFrameAndSendsTheClampedPosition() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        let view = try XCTUnwrap(session.pane(id))
        try drag(session, id, dx: -3000, dy: 0)
        wait("the clamped position reaches the server") { self.floats(client).first { $0.pane == id }?.x == 0 }
        wait("the edit settles") { !session.editing() }
        let frame = try screen(view)
        XCTAssertLessThan(frame.minX, owner.window.frame.minX - 100, "the float is past the main window's edge")
        let other = try XCTUnwrap(session.pane(PaneID(number: 3)))
        let otherBefore = try screen(other)
        session.edit(.float(KoSchema.EditFloat(pane: PaneID(number: 3), x: 14, y: 6)), nil)
        wait("the owner shows the unrelated edit") {
            owner.testModel?.layout.layout.openSessions.first?.floats.first { $0.pane == PaneID(number: 3) }?.x == 14 && !session.editing()
        }
        XCTAssertNotEqual(try screen(other).minX, otherBefore.minX, "the unrelated update was applied")
        XCTAssertEqual(try screen(view).minX, frame.minX, "an unrelated layout update does not snap the float back")
    }

    func testARemoteMoveReleasesTheLocalPosition() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        let view = try XCTUnwrap(session.pane(id))
        try drag(session, id, dx: -3000, dy: 0)
        wait("settled at the edge") { self.floats(client).first { $0.pane == id }?.x == 0 && !session.editing() }
        XCTAssertLessThan(try screen(view).minX, owner.window.frame.minX - 100, "the float is past the main window's edge")
        session.edit(.float(KoSchema.EditFloat(pane: id, x: 15, y: 1)), nil)
        wait("another client moved it") { self.floats(client).first { $0.pane == id }?.x == 15 }
        wait("the float follows the layout") { ((try? self.screen(view).minX) ?? 0) > owner.window.frame.minX }
    }

    func testAFloatThatBecomesKeyIsTheActivePaneWithoutAStroke() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let terminal = try XCTUnwrap(session.floatLayers.values.first)
        let id = PaneID(number: 3)
        let host = try XCTUnwrap(session.pane(id)?.window as? FloatWindow)
        XCTAssertTrue(host.canBecomeMain)
        XCTAssertTrue(host.canBecomeKey)
        XCTAssertNil(host.parent)
        XCTAssertTrue(owner.inputWindow === owner.window, "without a key float the main window has the input")
        host.testInput(true)
        (owner.window as? OwnerWindow)?.testInput(false)
        host.becameKey()
        wait("its pane is the active pane") { (try? client.model())?.selection.pane == id }
        wait("the owner's window shows its pane as active") { terminal.active == id }
        session.views.forEach { $0.updateFocusTreatment() }
        XCTAssertEqual(terminal.visualChromes.first { $0.pane == id }?.treatment, .plain)
        XCTAssertEqual(terminal.visualChromes.first { $0.pane == PaneID(number: 2) }?.treatment, .overlay)
        XCTAssertTrue(owner.owns(host))
        XCTAssertTrue(owner.inputWindow === host, "the owner routes input to the key float")
        XCTAssertTrue(owner.inputResponder === host.firstResponder)
        XCTAssertTrue(PaneView.owner(owner.inputResponder) === session.pane(id), "the menu and the palette act on the float's pane")
    }

    func testKeyFloatShiftsEveryTiledPaneButNeverFloatPaper() throws {
        for tree in [sleep, split] {
            let (owner, _) = try shown(floatLayout(border: false, tree: tree))
            let session = try XCTUnwrap(owner.testSession)
            let terminal = try XCTUnwrap(session.windows.values.first { !$0.isHidden })
            let host = try XCTUnwrap(session.hostWindows.first)
            let pane = try XCTUnwrap(host.content.pane.flatMap(session.pane))
            host.makeFirstResponder(pane)
            host.testInput(true)
            (owner.window as? OwnerWindow)?.testInput(false)
            session.views.forEach { $0.updateFocusTreatment() }
            for tiled in terminal.displayedPanes.filter(\.transparentPaper) {
                XCTAssertTrue(tiled.shiftedBackground, "a key float shifts every tiled pane, including a sole pane")
                XCTAssertEqual(terminal.visualChromes.first { $0.pane == tiled.pane }?.treatment, .plain)
                XCTAssertFalse(tiled.runtimeFocused)
            }
            for floating in session.floatLayers.values.flatMap(\.displayedPanes) {
                XCTAssertFalse(floating.shiftedBackground, "float paper is never shifted")
                XCTAssertEqual(session.floatLayers.values.first?.visualChromes.first { $0.pane == floating.pane }?.treatment, floating === pane ? .plain : .overlay)
            }
            let main = try XCTUnwrap(owner.window as? OwnerWindow)
            let tiled = try XCTUnwrap(terminal.displayedPanes.first { $0.transparentPaper })
            main.makeFirstResponder(tiled)
            main.testInput(true)
            session.views.forEach { $0.updateFocusTreatment() }
            XCTAssertFalse(tiled.shiftedBackground)
            XCTAssertTrue(tiled.runtimeFocused)
            XCTAssertEqual(session.floatLayers.values.first?.visualChromes.first { $0.pane == pane.pane }?.treatment, .overlay)
            main.testInput(false)
            session.views.forEach { $0.updateFocusTreatment() }
            XCTAssertTrue(terminal.displayedPanes.filter(\.transparentPaper).allSatisfy(\.shiftedBackground))
            XCTAssertFalse(pane.shiftedBackground)
            owner.close()
        }
    }

    func testFindKeepsThePanePaperFocusedButNotTheTerminalCursor() throws {
        let (owner, _) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let pane = try XCTUnwrap(session.pane(PaneID(number: 1)))
        let host = try XCTUnwrap(owner.window as? OwnerWindow)
        host.testInput(true)
        host.makeFirstResponder(pane)
        XCTAssertTrue(pane.visualSurfaceFocused)
        pane.showFind()
        let find = try XCTUnwrap(pane.find)
        XCTAssertTrue(find.field.currentEditor() === host.firstResponder)
        XCTAssertTrue(OwnerWindow.focusedPane === pane)
        XCTAssertFalse(pane.shiftedBackground)
        XCTAssertFalse(pane.visualSurfaceFocused, "Find takes keyboard input, not the terminal surface")
        find.close()
        host.makeFirstResponder(pane)
        XCTAssertTrue(pane.visualSurfaceFocused, "returning to the terminal restores its cursor focus")
    }

    func testFindNamesWhatItSearches() throws {
        let (owner, _) = try shown(twoFloats)
        let pane = try XCTUnwrap(owner.testSession?.pane(PaneID(number: 2)))
        for (page, title) in [(false, "Find in Terminal"), (true, "Find in Page"), (false, "Find in Terminal")] {
            pane.updateSurface(.terminal(.init(webview: page ? .init(page: .init(path: "/"), serving: false) : nil)))
            pane.showFind()
            let find = try XCTUnwrap(pane.find)
            XCTAssertEqual([find.accessibilityLabel(), find.field.placeholderAttributedString?.string, find.field.accessibilityLabel()], [title, title, title])
        }
    }

    func testALateKeySheetRestoresItsMainWindowsPaperButNotItsCursor() throws {
        class Sheet: NSWindow {
            weak var host: NSWindow?
            override var sheetParent: NSWindow? { host }
        }
        let (owner, _) = try shown(floatLayout(border: false, tree: split))
        let main = try XCTUnwrap(owner.window as? OwnerWindow)
        let session = try XCTUnwrap(owner.testSession)
        let pane = try XCTUnwrap(session.pane(PaneID(number: 1)))
        let terminal = try XCTUnwrap(session.windows.values.first { !$0.isHidden })
        main.testInput(true)
        main.makeFirstResponder(pane)
        let center = NotificationCenter.default
        center.post(name: NSWindow.didResignKeyNotification, object: main)
        var turnFinished = false
        DispatchQueue.main.async { turnFinished = true }
        wait("the resign repaint finishes before the sheet becomes key") { turnFinished }
        XCTAssertNil(OwnerWindow.inputWindow)
        XCTAssertTrue(pane.shiftedBackground)
        let sheet = Sheet(contentRect: .zero, styleMask: .titled, backing: .buffered, defer: false)
        sheet.isReleasedWhenClosed = false
        sheet.host = main
        defer { sheet.close() }
        let repaint = main.focusChanged
        var repaints = 0
        main.focusChanged = { old, next in repaints += 1; repaint(old, next) }
        center.post(name: NSWindow.didBecomeKeyNotification, object: sheet)
        XCTAssertTrue(OwnerWindow.inputWindow === main, "a late key sheet restores its Kido owner")
        XCTAssertFalse(pane.shiftedBackground, "the late key sheet restores the active pane's pure paper")
        XCTAssertFalse(pane.visualSurfaceFocused, "the sheet, not the terminal, has keyboard focus")
        XCTAssertEqual(repaints, 1)
        center.post(name: NSWindow.didBecomeKeyNotification, object: sheet)
        XCTAssertEqual(repaints, 1, "an unchanged key sheet must not repaint again")
        center.post(name: NSWindow.didResignKeyNotification, object: sheet)
        wait("leaving the key sheet clears its owner focus") { OwnerWindow.inputWindow == nil }
        XCTAssertTrue(pane.shiftedBackground)
        XCTAssertEqual(repaints, 2)
    }

    func testKeyHandoffDoesNotRepaintTheIntermediateNotKeyState() throws {
        let main = OwnerWindow(contentRect: .zero, styleMask: .titled, backing: .buffered, defer: false, input: true)
        let float = OwnerWindow(contentRect: .zero, styleMask: .borderless, backing: .buffered, defer: false, input: false)
        main.isReleasedWhenClosed = false
        float.isReleasedWhenClosed = false
        defer { main.close(); float.close() }
        var paints: [String] = []
        let paint: (NSResponder?, NSResponder?) -> Void = { _, _ in
            paints.append(main.isInputWindow ? "main" : float.isInputWindow ? "float" : "none")
        }
        main.focusChanged = paint
        float.focusChanged = paint
        let center = NotificationCenter.default
        center.post(name: NSWindow.didResignKeyNotification, object: main)
        XCTAssertEqual(paints, [], "resign must not paint before the next window becomes key")
        center.post(name: NSWindow.didBecomeKeyNotification, object: float)
        XCTAssertFalse(paints.isEmpty)
        XCTAssertTrue(paints.allSatisfy { $0 == "float" }, "the handoff paints only the new key state")
        paints.removeAll()
        center.post(name: NSWindow.didResignKeyNotification, object: float)
        XCTAssertEqual(paints, [])
        center.post(name: NSWindow.didBecomeKeyNotification, object: main)
        XCTAssertFalse(paints.isEmpty)
        XCTAssertTrue(paints.allSatisfy { $0 == "main" })
        paints.removeAll()
        var turnFinished = false
        DispatchQueue.main.async { turnFinished = true }
        wait("the deferred resign callbacks finish") { turnFinished }
        XCTAssertEqual(paints, [], "a Kido become-key cancels the deferred resign paint")
        center.post(name: NSWindow.didResignKeyNotification, object: main)
        XCTAssertEqual(paints, [], "leaving Kido also waits one turn")
        wait("leaving Kido paints the not-key state") { paints.contains("none") }
        XCTAssertTrue(paints.allSatisfy { $0 == "none" })
    }

    func testAnotherTabKeepsTheFloatsAndAClosedPaneClosesItsWindow() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let first = try XCTUnwrap(session.windows.values.first { !$0.isHidden })
        let id = try XCTUnwrap(first.windowID)
        let view = try XCTUnwrap(session.pane(PaneID(number: 2)))
        XCTAssertFalse(view.isHiddenOrHasHiddenAncestor)
        session.show(nil)
        XCTAssertFalse(view.isHiddenOrHasHiddenAncestor)
        XCTAssertEqual(session.hostWindows.count, 2)
        session.show(id)
        XCTAssertFalse(view.isHiddenOrHasHiddenAncestor)
        XCTAssertEqual(session.hostWindows.count, 2)
        try client.delete(KO_DELETE_PANE, PaneID(number: 2))
        wait("the closed float's window is gone") { session.hostWindows.count == 1 && self.floats(client).count == 1 }
    }

    func testALayoutDuringALocalMoveLeavesTheNewerDragFrame() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        let host = try float(session, id)
        let terminal = try XCTUnwrap(session.floatLayers.values.first)
        try drag(session, id, dx: 120, dy: -120)
        let older = try XCTUnwrap(owner.testModel?.layout.layout.openSessions)
        try drag(session, id, dx: 120, dy: -120)
        let newer = host.frame
        session.update(older, shown: terminal.windowID, selected: nil, marks: [:])
        XCTAssertEqual(host.frame, newer, "an echo of the earlier edit does not move the float")
        wait("the edits settle") { !session.editing() }
        XCTAssertEqual(host.frame, newer)
        XCTAssertEqual(floats(client).first { $0.pane == id }.map { [$0.x, $0.y] }, owner.testModel?.layout.layout.openSessions.first?.floats.first { $0.pane == id }.map { [$0.x, $0.y] })
    }

    func testAFloatThatIsPresentedBeforeItsWindowAttachesGetsItsHostWhenItDoes() throws {
        let (owner, _) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let terminal = try XCTUnwrap(session.windows.values.first { !$0.isHidden })
        let id = try XCTUnwrap(terminal.windowID)
        let parent = try XCTUnwrap(session.superview)
        session.show(nil)
        session.removeFromSuperview()
        session.show(id)
        XCTAssertEqual(session.hostWindows.count, 2, "the hosts exist; nothing is placed without a window")
        parent.addSubview(session)
        wait("the hosts are presented over the main window") {
            session.hostWindows.count == 2 && session.hostWindows.allSatisfy { $0.delegate === owner && !$0.content.isHidden && $0.frame.width > 0 }
        }
    }

    func testRemovingAMovedFloatClosesItsWindow() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        try drag(session, id, dx: 40, dy: 0)
        try client.delete(KO_DELETE_PANE, id)
        wait("the float's window closed") { session.hostWindows.count == 1 }
        wait("the edits settle") { !session.editing() }
    }

    func testZoomingAndUnzoomingKeepsALocalPosition() throws {
        let (owner, client) = try shown(floatLayout(border: false, tree: split))
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 3)
        let view = try XCTUnwrap(session.pane(id))
        let visible = try XCTUnwrap(view.window?.screen?.visibleFrame)
        let initial = try screen(view)
        try drag(session, id, dx: visible.minX - initial.minX - initial.width / 2, dy: 0)
        wait("the position settled") { self.floats(client).first { $0.pane == id }?.x == 0 && !session.editing() }
        let frame = try screen(view)
        XCTAssertLessThan(frame.minX, visible.minX)
        XCTAssertGreaterThan(frame.maxX, visible.minX)
        session.paneCommand(.zoom, PaneID(number: 1))
        wait("the owner shows the zoom") { owner.testModel?.layout.layout.windows.first?.zoom == PaneID(number: 1) }
        XCTAssertFalse(view.isHiddenOrHasHiddenAncestor, "zoom keeps the float")
        session.paneCommand(.zoom, PaneID(number: 1))
        wait("the owner shows the zoom ended") { owner.testModel?.layout.layout.windows.first?.zoom == nil }
        XCTAssertFalse(view.isHiddenOrHasHiddenAncestor)
        XCTAssertEqual(try screen(view), frame, "the local position survives the zoom")
    }

    func testAMinimizedMainWindowKeepsTheFloatsAndTheBannerHidesThemWhileTheOwnerIsDown() throws {
        let (owner, _) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let view = try XCTUnwrap(session.pane(PaneID(number: 2)))
        XCTAssertFalse(view.isHiddenOrHasHiddenAncestor)
        owner.testBanner.isHidden = false
        XCTAssertTrue(view.isHiddenOrHasHiddenAncestor, "the banner covers the floats too")
        XCTAssertTrue(session.hostWindows.allSatisfy { $0.content.isHidden })
        owner.testBanner.isHidden = true
        XCTAssertFalse(view.isHiddenOrHasHiddenAncestor)
        owner.window.miniaturize(nil)
        if owner.window.isMiniaturized {
            session.syncHosts()
            XCTAssertFalse(view.isHiddenOrHasHiddenAncestor, "the floats stay independent of the minimized main window")
            owner.window.deminiaturize(nil)
            session.syncHosts()
            XCTAssertFalse(view.isHiddenOrHasHiddenAncestor)
        }
    }

    func testTheNoticesWindowCoversOnlyTheCardsAndIsRaisedWithTheFloats() throws {
        let (owner, _) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        owner.notices.testTime = 0
        owner.notices.show("Could not open a window", "window refused")
        let overlay = try XCTUnwrap(owner.notices.testWindow)
        XCTAssertTrue(overlay.shown)
        XCTAssertTrue(overlay.parent === owner.window, "the notices are a child of the main window")
        XCTAssertFalse(overlay.canBecomeKey)
        XCTAssertFalse(overlay.canBecomeMain)
        let column = owner.window.convertToScreen(owner.sidebar.content.convert(owner.sidebar.content.bounds, to: nil))
        XCTAssertLessThan(overlay.frame.width, column.width, "the window is the cards' size, so a click elsewhere reaches the window below")
        XCTAssertLessThan(overlay.frame.height, column.height / 2)
        let raises = owner.notices.testRaises
        session.pane(PaneID(number: 2))?.onSelect()
        XCTAssertEqual(owner.notices.testRaises, raises, "a float does not raise the main window's notices")
        let dismissed = owner.notices.testTransients.entries.map(\.id)
        dismissed.forEach(owner.notices.dismiss)
        XCTAssertFalse(overlay.shown, "without cards there is no window")
    }

    private func stackOrder(_ owner: WindowOwner) -> [PaneID] {
        NSApp.orderedWindows.reversed().compactMap { ($0 as? FloatWindow).flatMap { owner.owns($0) ? $0.content.pane : nil } }
    }

    private final class Recorded { var raises: [PaneID] = [] }

    private func record(_ session: SessionView) -> Recorded {
        let recorded = Recorded(), original = session.edit
        session.edit = { edit, key in
            if case .float(let float) = edit, float.z != nil { recorded.raises.append(float.pane) }
            original(edit, key)
        }
        return recorded
    }

    private func floatOrder(_ owner: WindowOwner) -> [PaneID] {
        owner.testSession?.floatLayers.values.flatMap(\.visualFloatHosts).compactMap(\.content.pane) ?? []
    }

    func testAPressOnTheLowerFloatRaisesItOnce() throws {
        let (owner, _) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        wait("the windows follow the z order") { self.stackOrder(owner) == self.floatOrder(owner) && self.floatOrder(owner).count == 2 }
        let initial = floatOrder(owner), lower = initial[0], upper = initial[1]
        let recorded = record(session)
        try XCTUnwrap(session.pane(lower)).onSelect()
        wait("the server orders the pressed float on top") { self.floatOrder(owner) == [upper, lower] }
        wait("its window is ordered over the other") { self.stackOrder(owner) == [upper, lower] }
        XCTAssertEqual(recorded.raises, [lower])
        try XCTUnwrap(session.pane(lower)).onSelect()
        session.edit(.float(KoSchema.EditFloat(pane: upper, x: 12, y: 5)), nil)
        wait("an unrelated layout update shows") { owner.testModel?.layout.layout.openSessions.first?.floats.first { $0.pane == upper }?.x == 12 && !session.editing() }
        XCTAssertEqual(recorded.raises, [lower], "a press on the top float and an unrelated update send no new raise")
    }

    func testKeyboardNavigationToTheLowerFloatRaisesIt() throws {
        let (owner, _) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        wait("the windows follow the z order") { self.stackOrder(owner) == self.floatOrder(owner) && self.floatOrder(owner).count == 2 }
        let initial = floatOrder(owner), lower = initial[0], upper = initial[1]
        let recorded = record(session)
        session.selectPane(lower)
        wait("the server orders the focused float on top") { self.floatOrder(owner) == [upper, lower] }
        wait("its window is ordered over the other") { self.stackOrder(owner) == [upper, lower] }
        XCTAssertEqual(recorded.raises, [lower])
    }

    func testFocusingATiledPaneLeavesTheFloatOrder() throws {
        let (owner, client) = try shown(floatLayout(border: false, tree: split))
        let session = try XCTUnwrap(owner.testSession)
        let tiled = PaneID(number: 1)
        let lower = floatOrder(owner)[0]
        session.selectPane(lower)
        wait("the lower float is active and on top") { self.floatOrder(owner).last == lower && self.stackOrder(owner).last == lower }
        let order = stackOrder(owner)
        session.selectPane(tiled)
        wait("the tiled pane is active") { (try? client.model())?.selection.pane == tiled }
        XCTAssertEqual(stackOrder(owner), order)
        XCTAssertEqual(floatOrder(owner), order)
    }

    func testAMainWindowMoveDoesNotMoveItsFloats() throws {
        let (owner, _) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let host = try XCTUnwrap(session.pane(PaneID(number: 2))?.window as? FloatWindow)
        XCTAssertEqual(host.position, .layout)
        let frame = host.frame
        owner.window.setFrameOrigin(NSPoint(x: owner.window.frame.minX + 80, y: owner.window.frame.minY - 30))
        session.edit(.float(KoSchema.EditFloat(pane: PaneID(number: 3), x: 4)), nil)
        wait("the unrelated edit settles") { !session.editing() }
        XCTAssertEqual(host.frame, frame)
    }

    func testAResizeWithoutALocalFrameStillFollowsTheLayout() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let host = try XCTUnwrap(session.pane(PaneID(number: 2))?.window as? FloatWindow)
        let oldCols = try XCTUnwrap(client.model().layout.layout.windows.first).cols
        var frame = owner.window.frame
        frame.size.width -= 160
        owner.window.setFrame(frame, display: true)
        wait("the resize reaches the server") { ((try? client.model().layout.layout.windows.first?.cols) ?? oldCols) < oldCols }
        XCTAssertEqual(host.position, .layout)
    }

    func testAChangeOfTheSpaceKeepsAFloatThatTheAppPlaced() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        let host = try float(session, id)
        let other = NSWindow(contentRect: NSRect(x: 100, y: 100, width: 400, height: 300), styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        other.isReleasedWhenClosed = false
        other.collectionBehavior = .fullScreenPrimary
        addTeardownBlock { @MainActor in other.close() }
        other.makeKeyAndOrderFront(nil)
        let entered = expectation(forNotification: NSWindow.didEnterFullScreenNotification, object: other)
        other.toggleFullScreen(nil)
        wait(for: [entered], timeout: 5)
        let before = host.frame.origin
        _ = try client.edit(.float(.init(pane: id, x: 20, y: 8)))
        wait("the other client's move shows") { host.frame.origin != before && !session.editing() }
        let origin = host.frame.origin
        let edits = recorded(session)
        // The pointer comes to rest on the bar during the change.
        let exiting = NotificationCenter.default.addObserver(forName: NSWindow.didExitFullScreenNotification, object: other, queue: nil) { _ in
            MainActor.assumeIsolated {
                guard let moved = NSEvent.mouseEvent(with: .mouseMoved, location: NSPoint(x: host.frame.width / 2, y: host.frame.height - 16), modifierFlags: [], timestamp: 0, windowNumber: host.windowNumber,
                                                     context: nil, eventNumber: 0, clickCount: 0, pressure: 0) else { return XCTFail("no event") }
                host.mouseMoved(with: moved)
            }
        }
        addTeardownBlock { NotificationCenter.default.removeObserver(exiting) }
        let changed = expectation(forNotification: NSApplication.didChangeScreenParametersNotification, object: nil)
        other.toggleFullScreen(nil)
        wait(for: [changed], timeout: 5)
        wait("the edits settle") { !session.editing() }
        XCTAssertEqual(host.frame.origin, origin)
        XCTAssertEqual(edits.floats.map { "\($0)" }, [])
        XCTAssertEqual(floats(client).first { $0.pane == id }.map { [$0.x, $0.y] }, [20, 8])
    }

    func testSidebarResizeAndFullscreenKeepTheLocalOrigin() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        let view = try XCTUnwrap(session.pane(id))
        let visible = try XCTUnwrap(view.window?.screen?.visibleFrame)
        let initial = try screen(view)
        try drag(session, id, dx: visible.minX - initial.minX - initial.width / 2, dy: 0)
        wait("the move settles") { !session.editing() }
        let host = try XCTUnwrap(view.window as? FloatWindow)
        let outside = host.frame
        XCTAssertLessThan(outside.minX, visible.minX)
        let cols = try XCTUnwrap(client.model().layout.layout.windows.first).cols
        owner.sidebar.splitView.setPosition(owner.sidebar.splitView.subviews[0].frame.width + 48, ofDividerAt: 0)
        wait("the sidebar's new room reaches the server") { ((try? client.model().layout.layout.windows.first?.cols) ?? cols) != cols }
        XCTAssertEqual(host.frame, outside)
        try drag(session, id, dx: visible.midX - host.frame.midX, dy: visible.midY - host.frame.midY)
        wait("the float returns inside the screen") { !session.editing() }
        let origin = host.frame.origin
        let place = try XCTUnwrap(floats(client).first { $0.pane == id })
        let edits = recorded(session)
        func fullScreen(_ window: NSWindow, _ what: String) throws {
            let adjusted = expectation(forNotification: NSApplication.didChangeScreenParametersNotification, object: nil)
            window.toggleFullScreen(nil)
            wait(for: [adjusted], timeout: 5)
            wait("the edits settle") { !session.editing() }
            XCTAssertEqual(host.frame.origin, origin, what)
            XCTAssertEqual(edits.floats.map { "\($0)" }, [], what)
            XCTAssertEqual(floats(client).first { $0.pane == id }.map { [$0.x, $0.y] }, [place.x, place.y], what)
            XCTAssertTrue(host.isVisible && !host.content.isHidden, what)
            XCTAssertFalse(host.isMovable, what)
        }
        try fullScreen(owner.window, "enter")
        try fullScreen(owner.window, "exit")
        let (other, _) = try shown(#""windows":[{"name":"other","tree":\#(sleep)}]"#)
        try fullScreen(other.window, "another owner enters")
        try fullScreen(other.window, "another owner exits")
    }

    func testAPressInTheBarStartsTheSystemsDrag() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2), other = PaneID(number: 3)
        let host = try float(session, id)
        let layer = try XCTUnwrap(session.floatLayer(of: id))
        var drags = 0
        host.visualDrag = { _ in drags += 1 }
        let content = host.convertPoint(toScreen: NSPoint(x: host.frame.width / 2, y: 20))
        let dock = host.convertPoint(toScreen: host.dock.convert(CGPoint(x: host.dock.bounds.midX, y: host.dock.bounds.midY), to: nil))
        func press(_ point: NSPoint, flags: NSEvent.ModifierFlags = [], clicks: Int = 1) throws {
            NSApp.postEvent(try mouse(.leftMouseUp, content, in: host, flags: flags), atStart: true)
            host.sendEvent(try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDown, location: host.convertPoint(fromScreen: point), modifierFlags: flags, timestamp: 0,
                                                            windowNumber: host.windowNumber, context: nil, eventNumber: 0, clickCount: clicks, pressure: 1)))
            XCTAssertFalse(host.isMovable)
        }
        XCTAssertFalse(host.isMovable)
        func above() -> Bool { NSApp.orderedWindows.first { $0 === host || $0 === owner.window } === host }
        owner.window.order(.above, relativeTo: host.windowNumber)
        XCTAssertFalse(above())
        func top() -> PaneID? { floats(client).max { $0.z < $1.z }?.pane }
        try client.select(KO_SELECT_PANE, id)
        wait("the float is on top") { top() == id && !session.editing() }
        _ = try client.edit(.float(.init(pane: other, z: 2)))
        wait("the other float covers it") { top() == other && layer.active == id }
        ownerCaughtUp(owner, client)
        owner.window.order(.above, relativeTo: host.windowNumber)
        let edits = recorded(session)
        try press(barPoint(host), flags: .command)
        XCTAssertEqual(drags, 1, "Command moves without a raise")
        XCTAssertFalse(above())
        XCTAssertEqual(edits.floats.map { "\($0)" }, [])
        drags = 0
        try press(barPoint(host))
        XCTAssertEqual(drags, 1, "a press with no move before it")
        XCTAssertTrue(above())
        try press(barPoint(host), flags: .option)
        XCTAssertTrue(layer.visualPaneDragging)
        NSApp.sendEvent(try mouse(.leftMouseUp, barPoint(host), in: host, flags: .option))
        try press(dock)
        NSApp.sendEvent(try mouse(.leftMouseUp, content, in: host))
        try press(content)
        XCTAssertEqual(drags, 1)
        let sheet = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 100, height: 50), styleMask: [.titled], backing: .buffered, defer: false)
        sheet.isReleasedWhenClosed = false
        host.beginSheet(sheet)
        try press(barPoint(host))
        XCTAssertEqual(drags, 2, "AppKit's title bar moves a window with a sheet")
        host.endSheet(sheet)
        try press(barPoint(host), clicks: 2)
        XCTAssertEqual(drags, 2)
    }

    func testAFloatWithItsBarAboveTheScreenComesBack() {
        let frame = CGRect(x: 0, y: 0, width: 400, height: 300)
        XCTAssertFalse(FloatWindow.barShows(frame, on: [CGRect(x: 0, y: -600, width: 1000, height: 800)]))
        XCTAssertTrue(FloatWindow.barShows(frame, on: [CGRect(x: 0, y: -600, width: 1000, height: 880)]))
        let usable = FloatWindow.belowMenuBar(CGRect(x: 0, y: 0, width: 1000, height: 800), visible: CGRect(x: 0, y: 80, width: 1000, height: 695))
        XCTAssertTrue(FloatWindow.barShows(CGRect(x: 100, y: -250, width: 400, height: 300), on: [usable]), "a bar behind the Dock")
        XCTAssertFalse(FloatWindow.barShows(frame, on: [CGRect(x: 370, y: 0, width: 1000, height: 800)]), "only the Dock button is left")
        XCTAssertTrue(FloatWindow.barShows(frame, on: [CGRect(x: 360, y: 0, width: 1000, height: 800)]))
    }

    func testAFloatThatLosesItsScreenComesBack() throws {
        let (owner, _) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let host = try float(session, PaneID(number: 2))
        func barShows() -> Bool { FloatWindow.barShows(host.frame, on: NSScreen.screens.map { FloatWindow.belowMenuBar($0.frame, visible: $0.visibleFrame) }) }
        XCTAssertTrue(barShows())
        let edits = recorded(session)
        // AppKit clamps a move of a window that shows, and the delegate would send this one.
        let delegate = host.delegate, above = NSScreen.screens.map(\.frame.maxY).max()! + 100
        host.delegate = nil
        host.orderOut(nil)
        host.setFrameOrigin(NSPoint(x: host.frame.minX, y: above))
        host.delegate = delegate
        XCTAssertFalse(barShows())
        NotificationCenter.default.post(name: NSApplication.didChangeScreenParametersNotification, object: NSApp)
        wait("the edits settle") { !session.editing() }
        XCTAssertTrue(barShows())
        XCTAssertEqual(edits.floats.count, 1)
        host.orderFront(nil)
    }

    func testThePaletteFindsAFloatingChildWithoutASidebarRow() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        _ = try client.edit(.split(.init(axis: .h, new: .init(parent: PaneID(number: 1)), pane: PaneID(number: 1))))
        wait("the child is projected") { owner.projection.items.values.contains { $0.item.pane.parent == PaneID(number: 1) } }
        let child = try XCTUnwrap(owner.projection.items.values.first { $0.item.pane.parent == PaneID(number: 1) }?.item.id)
        session.edit(.float(.init(pane: child)), nil)
        wait("the child floats") { !session.editing() && owner.projection.items[child]?.placement == .floating }
        XCTAssertFalse(SidebarFeed.sidebarRows(owner.snapshot, scope: owner.sidebarScope, expanded: []).contains { $0.target?.pane == child })
        let row = try XCTUnwrap(PaletteEntry.panes(owner).first { if case .pane(let target) = $0.id { target.pane == child } else { false } })
        XCTAssertEqual(row.detail, "s")
        XCTAssertNil(row.check())
    }

    func testAKeyFloatBlocksMainWindowMenusAndTheirKeys() throws {
        let (owner, _) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let pane = try XCTUnwrap(session.pane(PaneID(number: 2)))
        let host = try XCTUnwrap(pane.window as? FloatWindow)
        host.testInput(true)
        let shell = try XCTUnwrap(PaneCommand.menu.submenu)
        let allowed = Set(["Close Pane", "Float Pane", "Dock Pane"])
        for item in shell.items where !item.isSeparatorItem {
            XCTAssertEqual(pane.canPerformMenuItem(item), allowed.contains(item.title), item.title)
        }
        let menus = SessionMenus()
        menus.update(SessionModel())
        for item in menus.window.items + menus.session.items where !item.isSeparatorItem && item.target === menus {
            XCTAssertFalse(menus.validateMenuItem(item), item.title)
        }
        for action in [#selector(Sidebar.toggleSidebar(_:)), #selector(Sidebar.focusSidebar(_:)), #selector(NSWindow.toggleFullScreen(_:)), #selector(AppDelegate.closeWindow)] {
            let item = NSMenuItem(title: "main", action: action, keyEquivalent: "")
            XCTAssertFalse(owner.validateMenuItem(item))
        }
        for action in [#selector(PaneView.showFind(_:)), #selector(PaneView.findNext(_:)), #selector(PaneView.toggleCopyMode(_:))] {
            XCTAssertTrue(pane.canPerformMenuItem(NSMenuItem(title: "pane", action: action, keyEquivalent: "")))
        }
        let menu = NSMenu()
        let windows = NSMenuItem(title: "Window", action: nil, keyEquivalent: "")
        windows.submenu = menus.window
        menu.addItem(windows)
        let shellItem = NSMenuItem(title: "Shell", action: nil, keyEquivalent: "")
        shellItem.submenu = shell
        menu.addItem(shellItem)
        for (title, action, key, flags) in [("Sidebar", #selector(Sidebar.focusSidebar(_:)), "s", NSEvent.ModifierFlags.command), ("Hide Sidebar", #selector(Sidebar.toggleSidebar(_:)), "S", [.command, .shift]), ("Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control])] {
            let item = menu.addItem(withTitle: title, action: action, keyEquivalent: key)
            item.keyEquivalentModifierMask = flags
        }
        let key = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [.command, .shift], timestamp: 0, windowNumber: host.windowNumber, context: nil, characters: "}", charactersIgnoringModifiers: "}", isARepeat: false, keyCode: 30))
        XCTAssertTrue(CommandScope.consumes(key, menu: menu))
        let shown = session.windows.first { !$0.value.isHidden }?.key
        let originalMenu = NSApp.mainMenu
        NSApp.mainMenu = menu
        defer { NSApp.mainMenu = originalMenu }
        for webview in [false, true] {
            if webview { pane.updateSurface(.terminal(.init(webview: .init(page: .init(path: "/"), serving: false)))) }
            XCTAssertEqual(pane.webviewView != nil, webview)
            host.makeFirstResponder(pane.inputResponder)
            let before = pane.visualKeyEvents
            let browserBefore = pane.webviewView?.visualKeyEvents
            if webview { XCTAssertEqual(browserBefore, 0) }
            let layout = owner.testModel?.layout.layout
            for (characters, flags, code) in [("}", NSEvent.ModifierFlags.command.union(.shift), UInt16(30)), ("{", [.command, .shift], 33), ("s", .command, 1), ("S", [.command, .shift], 1), ("d", .command, 2), ("\u{f702}", [.command, .option], 123), ("[", [.command, .control], 33), ("f", [.command, .control], 3)] {
                let blocked = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: 0, windowNumber: host.windowNumber, context: nil, characters: characters, charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code))
                XCTAssertTrue(host.performKeyEquivalent(with: blocked), characters)
                host.sendEvent(blocked)
            }
            XCTAssertEqual(owner.testModel?.layout.layout, layout)
            XCTAssertEqual(session.windows.first { !$0.value.isHidden }?.key, shown)
            XCTAssertEqual(pane.visualKeyEvents, before)
            XCTAssertEqual(pane.webviewView?.visualKeyEvents, browserBefore)
        }
        var sent = false
        menus.send = { _ in sent = true }
        menus.run(try XCTUnwrap(menus.window.items.first))
        XCTAssertFalse(sent)
        XCTAssertEqual(session.windows.first { !$0.value.isHidden }?.key, shown)
        for item in shell.items where item.action == #selector(PaneView.runCommand(_:)) { item.target = pane }
        let close = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .command, timestamp: 0, windowNumber: host.windowNumber, context: nil, characters: "w", charactersIgnoringModifiers: "w", isARepeat: false, keyCode: 13))
        XCTAssertFalse(CommandScope.consumes(close, menu: menu))
        XCTAssertTrue(host.performKeyEquivalent(with: close))
        XCTAssertTrue(owner.preparedAlert?.host === host)
        owner.respondToAlert(.alertSecondButtonReturn)
        wait("the close confirmation is dismissed") { owner.sheet == nil }
        let dock = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [.command, .option], timestamp: 0, windowNumber: host.windowNumber, context: nil, characters: "f", charactersIgnoringModifiers: "f", isARepeat: false, keyCode: 3))
        XCTAssertFalse(CommandScope.consumes(dock, menu: menu))
        XCTAssertTrue(host.performKeyEquivalent(with: dock))
        wait("the allowed shortcut docks the focused float") { owner.projection.items[pane.pane]?.placement == .tiled(WindowID(number: 1)) && !session.editing() }
        (owner.window as? OwnerWindow)?.testInput(true)
        XCTAssertFalse(CommandScope.consumes(key, menu: menu))
    }

    func testFloatChromeHasNoToolbarAndItsCapsulesStandUnderTheBar() throws {
        let (owner, _) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let view = try XCTUnwrap(session.pane(PaneID(number: 2)))
        let host = try XCTUnwrap(view.window as? FloatWindow)
        let chrome = try XCTUnwrap(session.floatLayers.values.flatMap(\.visualChromes).first { $0.pane == view.pane })
        let placement = PaneLayout(viewport: chrome.bounds, cell: view.cell, pixel: 1 / host.backingScaleFactor)
        XCTAssertEqual(chrome.content, CGRect(x: placement.before.width, y: placement.before.height, width: 20 * view.cell.width, height: 6 * view.cell.height))
        XCTAssertEqual(chrome.bounds.size, host.contentFrame.size)
        view.layoutSubtreeIfNeeded()
        XCTAssertEqual(try XCTUnwrap(chrome.subviews.first { $0 is RuntimePill }).frame.minY, 8)
        chrome.hover(chrome, CGPoint(x: chrome.bounds.maxX - 20, y: 20))
        XCTAssertFalse(chrome.subviews.contains { $0 is PaneToolbar })
        view.showFind()
        view.layoutSubtreeIfNeeded()
        let find = try XCTUnwrap(view.find)
        XCTAssertEqual(find.frame.minY, 8)
        XCTAssertEqual(find.frame.maxX, chrome.bounds.width - 8)
    }

    func testAChildDockedOutsideItsParentsWindowFloatsAgainAndDocksLocally() throws {
        let (owner, client) = try shown(twoFloats.replacingOccurrences(of: #""tree":\#(sleep)}]"#, with: #""tree":\#(sleep)},{"name":"other","tree":\#(sleep)}]"#))
        let session = try XCTUnwrap(owner.testSession)
        _ = try client.edit(.split(.init(axis: .h, new: .init(parent: PaneID(number: 1)), pane: PaneID(number: 1))))
        wait("the child is projected") { owner.projection.items.values.contains { $0.item.pane.parent == PaneID(number: 1) } }
        let child = try XCTUnwrap(owner.projection.items.values.first { $0.item.pane.parent == PaneID(number: 1) }?.item.id)
        owner.paneCommand(.float, child)
        wait("the child floats") { session.pane(child)?.window is FloatWindow && !session.editing() }
        session.edit(.dock(.init(edge: .left, pane: child, target: PaneID(number: 2))), nil)
        wait("the child docks in another window") { owner.testModel?.layout.layout.window(WindowID(number: 2))?.panes.contains(child) == true && !session.editing() }
        owner.showWindow(WindowID(number: 2))
        XCTAssertEqual(owner.floatState(child), .float)
        owner.paneCommand(.float, child)
        wait("the child floats in its new window") { owner.testModel?.layout.layout.openSessions.first?.floats.contains { $0.pane == child } == true && !session.editing() }
        var edits: [KoSchema.Edit] = []
        owner.testEditor { edit in
            DispatchQueue.main.sync { edits.append(edit) }
            return try client.edit(edit)
        }
        owner.paneCommand(.float, child)
        wait("the child docks in its own window") { owner.testModel?.layout.layout.window(WindowID(number: 2))?.panes.contains(child) == true && owner.projection.items[child]?.placement == .tiled(WindowID(number: 2)) && !session.editing() }
        XCTAssertEqual(edits, [.unfloat(.init(edge: .right, pane: child, target: PaneID(number: 2)))])
    }

    func testClosingTheLastTiledPanePromotesItsFloatWithTheSamePaneView() throws {
        let (owner, client) = try shown(#""windows":[{"name":"w","tree":\#(sleep)}],"floats":[\#(child)]"#)
        let session = try XCTUnwrap(owner.testSession), id = PaneID(number: 2)
        let pane = try XCTUnwrap(session.pane(id)), host = try XCTUnwrap(pane.window as? FloatWindow)
        try client.delete(KO_DELETE_PANE, PaneID(number: 1))
        wait("the sole float is promoted") {
            owner.testModel?.layout.layout.windows.flatMap(\.panes) == [id] && session.pane(id)?.window === owner.window
        }
        XCTAssertTrue(session.pane(id) === pane)
        XCTAssertTrue(session.hostWindows.isEmpty)
        XCTAssertFalse(host.isVisible)
    }

    func testDockFromAnotherSessionSelectsTheFloatsLastShownWindow() throws {
        let pane = String(sleep.dropFirst(8).dropLast())
        let (owner, client) = try shown(#""windows":[{"name":"first","tree":\#(sleep)},{"name":"last","tree":\#(sleep)}],"floats":[{"pane":\#(pane),"x":2,"y":2,"cols":20,"rows":6}]},{"name":"other","windows":[{"name":"other","tree":\#(sleep)}]"#)
        let session = try XCTUnwrap(owner.testSession), id = PaneID(number: 3)
        owner.perform(.jump(.init(session: SessionID(number: 1), window: WindowID(number: 2), pane: PaneID(number: 2))))
        wait("the float session remembers its second window") { owner.testModel?.selection.pane == PaneID(number: 2) }
        owner.perform(.jump(.init(session: SessionID(number: 2), window: WindowID(number: 3), pane: PaneID(number: 4))))
        wait("the main window shows another session") { owner.testModel?.selection.session == SessionID(number: 2) }
        owner.paneCommand(.float, id)
        wait("Dock selects the float session and its last window") {
            owner.testModel?.selection.session == SessionID(number: 1) && owner.testModel?.selection.window == WindowID(number: 2)
                && owner.testModel?.layout.layout.window(WindowID(number: 2))?.panes.contains(id) == true && !session.editing()
        }
        XCTAssertEqual(try client.model().layout.layout.locate(id)?.place, .tiled(try XCTUnwrap(client.model().layout.layout.window(WindowID(number: 2)))))
    }

    func testRemovingTheFocusedFloatRestoresTheWindowsTiledFocus() throws {
        let (owner, client) = try shown(floatLayout(border: false, tree: split))
        let session = try XCTUnwrap(owner.testSession), id = PaneID(number: 3), focus = PaneID(number: 2)
        try client.focus(true)
        owner.perform(.jump(.init(session: SessionID(number: 1), window: WindowID(number: 1), pane: focus)))
        wait("the second tiled pane is the window focus") { owner.testModel?.layout.layout.windows.first?.focus == focus }
        let host = try XCTUnwrap(session.pane(id)?.window as? FloatWindow)
        host.makeKeyAndOrderFront(nil)
        host.becameKey()
        wait("the float is selected") { owner.testModel?.selection.pane == id }
        XCTAssertEqual(owner.testModel?.layout.layout.windows.first?.focus, focus)
        try client.delete(KO_DELETE_PANE, id)
        wait("the tiled focus has the selection and responder") {
            owner.testModel?.selection.pane == focus && owner.testModel?.selection.window == WindowID(number: 1)
                && PaneView.owner(owner.window.firstResponder)?.pane == focus
        }
        XCTAssertFalse(host.isVisible)
    }

    func testShowingAColdWindowWithDifferentCellsDoesNotMoveALayoutFloat() throws {
        let pane = String(sleep.dropFirst(8).dropLast())
        let (owner, client) = try shown(#""windows":[{"name":"shown","tree":\#(sleep)},{"name":"cold","tree":\#(sleep)}],"floats":[{"pane":\#(pane),"x":2,"y":2,"cols":20,"rows":6}]"#)
        let session = try XCTUnwrap(owner.testSession), id = PaneID(number: 3)
        let windows = try client.model().layout.layout.windows
        XCTAssertNotEqual(windows[0].rows, windows[1].rows)
        XCTAssertNil(session.windows[WindowID(number: 2)])
        let host = try XCTUnwrap(session.pane(id)?.window as? FloatWindow)
        host.position = .layout
        try XCTUnwrap(session.floatLayer(of: id)).place()
        let frame = host.frame
        owner.showWindow(WindowID(number: 2))
        XCTAssertEqual(host.frame, frame)
    }

    func testDockIntoAnExistingVisibleWindowKeepsTheFloatMemory() async throws {
        let pane = String(sleep.dropFirst(8).dropLast())
        let (owner, client) = try await shownAsync(#""windows":[{"name":"source","tree":\#(sleep)},{"name":"destination","tree":{"split":"h","children":[\#(sleep),\#(sleep)]}}],"floats":[{"pane":\#(pane),"x":2,"y":2,"cols":20,"rows":6}]"#)
        let session = try XCTUnwrap(owner.testSession), id = PaneID(number: 4)
        owner.perform(.jump(.init(session: SessionID(number: 1), window: WindowID(number: 2), pane: PaneID(number: 2))))
        await waitAsync("the existing destination is visible") { session.windows[WindowID(number: 2)]?.isHidden == false && owner.testModel?.selection.pane == PaneID(number: 2) }
        let frame = try XCTUnwrap(session.pane(id)?.window as? FloatWindow).frame
        session.edit(.dock(.init(edge: .left, pane: id, target: PaneID(number: 2))), nil)
        await waitAsync("the pane docks into the visible destination") { owner.testModel?.layout.layout.window(WindowID(number: 2))?.panes.contains(id) == true && !session.editing() }
        owner.paneCommand(.float, id)
        await waitAsync("the pane floats again in the destination") { owner.testModel?.layout.layout.openSessions.first?.floats.contains { $0.pane == id } == true && !session.editing() }
        XCTAssertEqual(try XCTUnwrap(session.pane(id)?.window).frame.origin, frame.origin)
        XCTAssertEqual(try client.model().layout.layout.locate(id)?.session.id, SessionID(number: 1))
    }

    func testOptionDragDocksIntoAnotherWindowAndFloatsAgainThere() async throws {
        let pane = String(sleep.dropFirst(8).dropLast())
        let (owner, client) = try await shownAsync(#""windows":[{"name":"source","tree":\#(sleep)},{"name":"other","tree":{"split":"h","children":[\#(sleep),\#(sleep)]}}],"floats":[{"pane":\#(pane),"x":2,"y":2,"cols":20,"rows":6}]"#)
        let board = NSPasteboard(name: .init("cross-window-" + UUID().uuidString))
        let receiver = privateOwner(host: .local, connection: owner.connection, runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)), start: false)
        receiver.connection.testServerDir = owner.connection.testServerDir
        addTeardownBlock { @MainActor in receiver.close(); board.releaseGlobally() }
        receiver.start()
        await waitAsync("the second window connects") { receiver.testBanner.isHidden && receiver.testSession != nil }
        WindowOwner.reconcileFloats([owner, receiver])
        receiver.perform(.jump(.init(session: SessionID(number: 1), window: WindowID(number: 2), pane: PaneID(number: 2))))
        await waitAsync("the receiving window is selected") { receiver.testModel?.selection.pane == PaneID(number: 2) }
        owner.window.orderFront(nil)
        receiver.window.orderFront(nil)
        owner.window.setFrameOrigin(CGPoint(x: -160, y: 100))
        receiver.window.setFrameOrigin(CGPoint(x: 450, y: 100))
        let session = try XCTUnwrap(owner.testSession)
        let terminal = try XCTUnwrap(session.windows[WindowID(number: 1)])
        let destination = try XCTUnwrap(receiver.testSession?.windows[WindowID(number: 2)])
        await waitAsync("the target is placed") { destination.visualGeometryReady }
        let id = PaneID(number: 4), targetID = PaneID(number: 2)
        let driver = try XCTUnwrap(session.floatLayer(of: id))
        session.edit(.float(.init(cols: 60, pane: id, rows: 20)), nil)
        await waitAsync("the remembered float is large") { self.floats(client).first { $0.pane == id }?.cols == 60 && !session.editing() }
        let remembered = try XCTUnwrap(floats(client).first { $0.pane == id })
        let host = try XCTUnwrap(session.pane(id)?.window as? FloatWindow)
        let target = try XCTUnwrap(destination.visualChromes.first { $0.pane == targetID })
        let end = receiver.window.convertPoint(toScreen: target.convert(CGPoint(x: 40, y: target.bounds.midY), to: nil))
        let ownerOrigin = owner.window.frame.origin
        let delegate = host.delegate
        host.delegate = nil
        owner.window.setFrameOrigin(receiver.window.frame.origin)
        let floatFrame = host.frame
        host.setFrameOrigin(CGPoint(x: end.x - 20, y: end.y - 20))
        XCTAssertTrue(host.frame.contains(end))
        XCTAssertTrue(owner.floatDropView(at: end, pane: id, windows: [host, receiver.window, owner.window]) === destination)
        XCTAssertTrue(owner.floatDropView(at: end, pane: id, windows: [owner.window, receiver.window]) === terminal)
        host.setFrame(floatFrame, display: false)
        owner.window.setFrameOrigin(ownerOrigin)
        host.delegate = delegate
        _ = try client.edit(.addSession(.init(name: "elsewhere", new: .init(command: .argv(.init(argv: ["/bin/sleep", "60"]))))))
        await waitAsync("the other session arrives") { receiver.testModel?.layout.layout.windows.count == 3 }
        receiver.perform(.jump(.init(session: SessionID(number: 2), window: WindowID(number: 3), pane: PaneID(number: 5))))
        await waitAsync("the other session is selected") { receiver.testModel?.selection.pane == PaneID(number: 5) }
        XCTAssertNil(owner.floatDropView(at: end, pane: id, windows: [receiver.window]))
        receiver.perform(.jump(.init(session: SessionID(number: 1), window: WindowID(number: 2), pane: PaneID(number: 2))))
        await waitAsync("the receiving window is selected again") { receiver.testModel?.selection.pane == PaneID(number: 2) }
        let (foreign, _) = try await shownAsync(twoFloats)
        foreign.window.setFrameOrigin(receiver.window.frame.origin)
        foreign.window.orderFront(nil)
        XCTAssertTrue(owner.floatDropView(at: end, pane: id, windows: [foreign.window, receiver.window]) === destination)
        foreign.close()
        receiver.window.orderFront(nil)
        let policy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.regular)
        defer { NSApp.setActivationPolicy(policy) }
        if !NSApp.isActive {
            let activated = expectation(forNotification: NSApplication.didBecomeActiveNotification, object: NSApp)
            NSApp.activate(ignoringOtherApps: true)
            await fulfillment(of: [activated], timeout: 5)
        }
        if !host.isKeyWindow {
            let keyed = expectation(forNotification: NSWindow.didBecomeKeyNotification, object: host)
            host.makeKeyAndOrderFront(nil)
            await fulfillment(of: [keyed], timeout: 5)
        }
        await waitAsync("the float owns the keyboard and its ko window focus") {
            host.isKeyWindow && NSApp.isActive && (try? client.model().selection.pane) == id
        }
        _ = try client.edit(.zoom(.init(pane: targetID, window: WindowID(number: 2))))
        await waitAsync("the destination is zoomed") { receiver.testModel?.layout.layout.window(WindowID(number: 2))?.zoom == targetID }
        XCTAssertNil(owner.floatDropView(at: end, pane: id, windows: [receiver.window]))
        _ = try client.edit(.zoom(.init(pane: nil, window: WindowID(number: 2))))
        await waitAsync("the destination is unzoomed") { receiver.testModel?.layout.layout.window(WindowID(number: 2))?.zoom == nil }
        _ = try client.edit(.zoom(.init(pane: PaneID(number: 1), window: WindowID(number: 1))))
        await waitAsync("the source is zoomed without disabling the destination") { owner.testModel?.layout.layout.window(WindowID(number: 1))?.zoom == PaneID(number: 1) }
        let submit = session.edit
        var edits: [KoSchema.Edit] = []
        session.edit = { edit, key in edits.append(edit); submit(edit, key) }
        let dock = session.dockFloat
        session.dockFloat = { edit, destination, pressed in edits.append(edit); dock(edit, destination, pressed) }
        let start = barPoint(host)
        host.sendEvent(try mouse(.leftMouseDown, start, in: host, flags: .option))
        NSApp.sendEvent(try mouse(.leftMouseDragged, end, in: host, flags: .option))
        XCTAssertNotNil(destination.visualPreview.rect, "the other window draws the bar")
        XCTAssertNil(terminal.visualPreview.rect)
        let released = host.frame
        NSApp.sendEvent(try mouse(.leftMouseUp, end, in: host, flags: .option))
        XCTAssertEqual(edits, [.dock(.init(edge: .left, pane: id, target: targetID))])
        await waitAsync("the float docks in the receiving window") { (try? client.model().layout.layout.window(WindowID(number: 2))?.panes.contains(id)) == true && !session.editing() }
        await waitAsync("the receiving pane has focus and its window is key") {
            receiver.testModel?.selection.pane == id && receiver.window.isKeyWindow && (try? client.model().layout.layout.window(WindowID(number: 2))?.focus) == id
        }
        let dockedPane = try XCTUnwrap(receiver.testSession?.pane(id))
        XCTAssertTrue(receiver.window.firstResponder === dockedPane.inputResponder)
        XCTAssertEqual(try client.model().layout.layout.window(WindowID(number: 1))?.focus, PaneID(number: 1))
        await waitAsync("the source still shows its own window") { session.windows[WindowID(number: 1)]?.isHidden == false }
        XCTAssertFalse(host.isVisible)
        let size = try XCTUnwrap(receiver.window.contentView).bounds.size
        receiver.window.setContentSize(CGSize(width: size.width - 300, height: size.height))
        await waitAsync("the receiving room is smaller than the remembered float") { owner.testModel?.layout.layout.window(WindowID(number: 2)).map { $0.cols < remembered.cols } == true }
        owner.paneCommand(.float, id)
        await waitAsync("Float Pane uses the current ko window") { (try? client.model().layout.layout.openSessions.first?.floats.contains { $0.pane == id }) == true && !session.editing() }
        let geometry = try XCTUnwrap(floats(client).first { $0.pane == id })
        XCTAssertEqual(geometry.cols, remembered.cols)
        XCTAssertEqual(geometry.rows, remembered.rows)
        let restored = try XCTUnwrap(session.pane(id)?.window as? FloatWindow)
        XCTAssertEqual(restored.frame.origin.x, released.origin.x, accuracy: 1)
        XCTAssertEqual(restored.frame.origin.y, released.origin.y, accuracy: 1)
    }

    private func escape(in host: FloatWindow) throws {
        host.sendEvent(try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: host.windowNumber, context: nil, characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}", isARepeat: false, keyCode: 53)))
    }

    func testADockButtonDragScrollsToTheListTail() async throws {
        let extra = (2...24).map { #",{"name":"w\#($0)","tree":\#(sleep)}"# }.joined()
        let paneSpec = String(sleep.dropFirst(8).dropLast())
        let (owner, client) = try await shownAsync(#""windows":[{"name":"first","tree":\#(sleep)}\#(extra)],"floats":[{"pane":\#(paneSpec),"x":12,"y":4,"cols":20,"rows":6}]"#)
        let session = try XCTUnwrap(owner.testSession)
        let id = try XCTUnwrap(floats(client).first?.pane)
        let host = try XCTUnwrap(session.pane(id)?.window as? FloatWindow)
        let driver = try XCTUnwrap(session.floatLayer(of: id))
        let policy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.regular)
        defer { NSApp.setActivationPolicy(policy) }
        NSApp.activate(ignoringOtherApps: true)
        owner.sidebar.isCollapsed = false
        owner.window.orderFront(nil)
        owner.window.contentView?.superview?.layoutSubtreeIfNeeded()
        host.makeKeyAndOrderFront(nil)
        await waitAsync("the dragged float is key") { NSApp.isActive && host.isKeyWindow && owner.testModel?.selection.pane == id }
        let start = dockCenter(host)
        let list = owner.sidebar.list, scroll = list.visualScroll, clip = scroll.contentView
        let last = list.table.rect(ofRow: list.table.numberOfRows - 1)
        clip.scroll(to: NSPoint(x: 0, y: max(0, last.maxY - clip.bounds.height - 65)))
        scroll.reflectScrolledClipView(clip)
        let original = clip.bounds
        let edge = owner.window.convertPoint(toScreen: clip.convert(NSPoint(x: clip.bounds.midX, y: clip.bounds.maxY - 2), to: nil))
        let home = host.frame
        func begin() throws {
            host.sendEvent(try mouse(.leftMouseDown, start, in: host))
            host.sendEvent(try mouse(.leftMouseDragged, edge, in: host))
        }
        try begin()
        XCTAssertEqual(clip.bounds, original)
        XCTAssertEqual(list.table.rect(ofRow: list.table.numberOfRows - 1), last)
        XCTAssertEqual(host.alphaValue, owner.runtime.chromeTheme.outageAlpha)
        XCTAssertTrue(driver.visualSidebarScrolling)
        await waitAsync("the pointer reaches a partly visible tail without a drag event") {
            let height = list.visualTailFrame.height
            return height > 2 && height < list.metrics.filterHeight
        }
        XCTAssertFalse(driver.visualSpringScheduled)
        try escape(in: host)
        XCTAssertFalse(driver.visualSidebarScrolling)
        XCTAssertNil(list.paneDrag)
        XCTAssertEqual(host.frame, home)
        XCTAssertEqual(host.alphaValue, 1)
        try begin()
        await waitAsync("the complete tail is offered") { list.paneDrag?.target == .newWindow && !driver.visualSidebarScrolling }
        XCTAssertEqual(list.visualTailFrame.height, list.metrics.filterHeight, accuracy: 1)
        XCTAssertEqual(host.alphaValue, owner.runtime.chromeTheme.outageAlpha)
        NSApp.sendEvent(try mouse(.leftMouseUp, edge, in: owner.window))
        await waitAsync("the float moves to a new tiled window") {
            owner.shownWindow == WindowID(number: 25) && owner.testModel?.selection.pane == id
        }
        XCTAssertNil(list.paneDrag)
        XCTAssertFalse(driver.visualSidebarScrolling)
    }

    func testAnotherOwnerTakingKeyCancelsTheFloatListTailOffer() async throws {
        let (owner, client) = try await shownAsync(twoFloats)
        let (other, _) = try await shownAsync(#""windows":[{"name":"other","tree":\#(sleep)}]"#)
        let session = try XCTUnwrap(owner.testSession)
        let id = try XCTUnwrap(floats(client).first?.pane)
        let layer = try XCTUnwrap(session.floatLayer(of: id))
        let host = try XCTUnwrap(session.pane(id)?.window as? FloatWindow)
        let policy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.regular)
        defer { NSApp.setActivationPolicy(policy) }
        NSApp.activate(ignoringOtherApps: true)
        owner.sidebar.isCollapsed = false
        owner.window.orderFront(nil)
        owner.window.contentView?.superview?.layoutSubtreeIfNeeded()
        host.makeKeyAndOrderFront(nil)
        await waitAsync("the dragged float is key") { NSApp.isActive && host.isKeyWindow && owner.testModel?.selection.pane == id }
        let list = owner.sidebar.list
        let tail = owner.window.convertToScreen(list.convert(list.visualTailFrame, to: nil))
        let start = dockCenter(host), end = NSPoint(x: tail.midX, y: tail.midY)
        let home = host.frame
        let blocker = try XCTUnwrap(session.pane(PaneID(number: 3))?.window as? FloatWindow)
        let blocked = blocker.frame
        let blockerHome = blocker.frame.origin
        let delegate = blocker.delegate
        blocker.delegate = nil
        defer { blocker.delegate = delegate }
        blocker.setFrameOrigin(NSPoint(x: blockerHome.x + end.x - blocked.midX, y: blockerHome.y + end.y - blocked.midY))
        blocker.order(.above, relativeTo: owner.window.windowNumber)
        host.sendEvent(try mouse(.leftMouseDown, start, in: host))
        host.sendEvent(try mouse(.leftMouseDragged, end, in: host))
        XCTAssertNotEqual(owner.sidebar.list.paneDrag?.target, .newWindow)
        XCTAssertEqual(host.alphaValue, owner.runtime.chromeTheme.outageAlpha)
        blocker.setFrameOrigin(blockerHome)
        host.sendEvent(try mouse(.leftMouseDragged, end, in: host))
        XCTAssertEqual(owner.sidebar.list.paneDrag?.target, .newWindow)
        XCTAssertEqual(host.alphaValue, owner.runtime.chromeTheme.outageAlpha)
        other.window.makeKeyAndOrderFront(nil)
        host.sendEvent(try mouse(.leftMouseUp, end, in: host))
        XCTAssertFalse(layer.visualPaneDragging)
        XCTAssertEqual(host.alphaValue, 1)
        XCTAssertTrue(other.window.isKeyWindow)
        XCTAssertEqual(host.frame, home)
        XCTAssertNil(owner.sidebar.list.paneDrag)
        XCTAssertNil(session.reorder.gesture)
        XCTAssertEqual(try client.model().layout.layout.openSessions.first?.windows.count, 1)
        XCTAssertTrue(floats(client).contains { $0.pane == id })
    }

    func testPendingListTailDockRestoresTheFloatWhenItsHostTransfers() throws {
        let (owner, client) = try shown(twoFloats)
        let source = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2), window = WindowID(number: 1)
        let pane = try XCTUnwrap(source.pane(id)), host = try XCTUnwrap(pane.window as? FloatWindow)
        owner.sidebar.isCollapsed = false
        owner.window.orderFront(nil)
        owner.window.contentView?.superview?.layoutSubtreeIfNeeded()
        let list = owner.sidebar.list
        let tail = owner.window.convertToScreen(list.convert(list.visualTailFrame, to: nil))
        let start = dockCenter(host), end = NSPoint(x: tail.midX, y: tail.midY)
        let entered = Latch()
        let response = DispatchSemaphore(value: 0)
        defer { response.signal() }
        owner.testEditor { _ in
            entered.set()
            _ = response.wait(timeout: .now() + 5)
            throw CocoaError(.userCancelled)
        }
        host.sendEvent(try mouse(.leftMouseDown, start, in: host))
        host.sendEvent(try mouse(.leftMouseUp, end, in: host))
        wait("the dock edit waits for its result") { entered.isSet && owner.testEditing }
        guard case .awaitingDock = host.position else { return XCTFail("expected a pending dock") }
        XCTAssertEqual(host.alphaValue, 1)

        let destination = SessionView(runtime: source.runtime)
        destination.client = client
        destination.surface = source.surface
        destination.frame = source.frame
        try XCTUnwrap(source.superview).addSubview(destination)
        defer { destination.close() }
        destination.adoptFloats(from: source)
        destination.update(try client.model().layout.layout.openSessions, shown: window, selected: nil, marks: [:])
        destination.show(window)
        XCTAssertTrue(destination.pane(id)?.window === host)
        XCTAssertEqual(host.alphaValue, 1)
        response.signal()
        wait("the refused edit settles") { !owner.testEditing }
        XCTAssertTrue(destination.pane(id)?.window === host)
        XCTAssertEqual(host.alphaValue, 1)
        XCTAssertTrue(floats(client).contains { $0.pane == id })
    }

    func testAnotherFloatThatClosesLeavesTheDockDrag() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2), other = PaneID(number: 3)
        let host = try float(session, id)
        let layer = try XCTUnwrap(session.floatLayer(of: id))
        let start = dockCenter(host)
        host.sendEvent(try mouse(.leftMouseDown, start, in: host))
        host.sendEvent(try mouse(.leftMouseDragged, CGPoint(x: start.x + 20, y: start.y - 20), in: host))
        try client.delete(KO_DELETE_PANE, other)
        wait("the other float closes") { session.hostWindows.count == 1 }
        XCTAssertTrue(layer.visualPaneDragging)
        XCTAssertEqual(host.alphaValue, owner.runtime.chromeTheme.outageAlpha)
        layer.cancelDrag()
        XCTAssertEqual(host.alphaValue, 1)
    }

    func testARightEdgeResizeKeepsALocalOriginThatDiffersFromTheCells() throws {
        let (owner, client) = try shown(twoFloats)
        let session = try XCTUnwrap(owner.testSession)
        let id = PaneID(number: 2)
        let host = try float(session, id)
        let before = try XCTUnwrap(floats(client).first { $0.pane == id })
        owner.window.setFrameOrigin(NSPoint(x: owner.window.frame.minX + 80, y: owner.window.frame.minY - 60))
        wait("the float has a local frame") { host.position != .layout }
        let origin = host.frame.origin
        try resize(session, id, dw: 80, dh: 0)
        wait("the float is wider") { (self.floats(client).first { $0.pane == id }?.cols ?? 0) > before.cols && !session.editing() }
        XCTAssertEqual(host.frame.origin, origin)
    }

}
