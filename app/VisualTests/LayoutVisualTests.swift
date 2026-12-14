import AppKit
import KoModel
import SnapshotTesting
import PaneGeometry
import SidebarFeed
import XCTest
@testable import Kido

// The layout of a private ko server in a WindowOwner, and the gestures that edit it. The snapshots
// record the placed geometry: pane content comes with the content bridge.
@MainActor final class LayoutVisualTests: VisualTestCase {
    private var dir = ""
    private var owner: WindowOwner!
    private let sleep = #"{"pane":{"new":{"command":{"type":"argv","argv":["/bin/sleep","600"]}}}}"#

    override func setUp() async throws {
        try await super.setUp()
        var template = Array("/tmp/ko-vl-XXXXXX".utf8CString)
        dir = String(cString: try XCTUnwrap(mkdtemp(&template)))
        PaneView.renderOffscreen = true
        let board = NSPasteboard(name: .init("ko-layout-" + UUID().uuidString))
        // The font of the recorded snapshots, so that only the layout differs.
        let config = dir + "/ghostty.yaml"
        try "app: {font: {size: 13}}\n".write(toFile: config, atomically: true, encoding: .utf8)
        let owner = privateOwner(host: .local, runtime: try XCTUnwrap(GhosttyRuntime(configFile: config, pasteboard: board)), start: false)
        owner.connection.testServerDir = dir
        self.owner = owner
        addTeardownBlock { @MainActor [dir] in
            owner.close()
            board.releaseGlobally()
            await KoServer.finishLaunches(dir: dir)
            _ = try? await Child.run(tools.ko, ["kill-server", "--server", dir])
            try? FileManager.default.removeItem(atPath: dir)
        }
        _ = try await KoServer.launch(dir: dir)
        // The terminal area of the recorded snapshots: a 700x560 session view.
        let content = try XCTUnwrap(owner.window.contentView)
        content.layoutSubtreeIfNeeded()
        let area = owner.sidebar.content.bounds.size
        owner.window.setContentSize(NSSize(width: content.bounds.width + 700 - area.width, height: content.bounds.height + 560 - area.height))
        content.layoutSubtreeIfNeeded()
        XCTAssertEqual(owner.sidebar.content.bounds.size, NSSize(width: 700, height: 560))
    }

    override func tearDown() async throws {
        owner = nil
        PaneView.renderOffscreen = false
        try await super.tearDown()
    }

    private func put(_ windows: String, floats: String = "[]") async throws {
        let draft = dir + "/draft.json"
        try #"{"revision":0,"layout":{"sessions":[{"name":"visual","windows":\#(windows),"floats":\#(floats)}]}}"#.write(toFile: draft, atomically: true, encoding: .utf8)
        let put = try await Child.run(tools.ko, ["api", "--server", dir, "-X", "PUT", "--input", draft, "/layout"])
        XCTAssertEqual(put.status, 0, put.err)
        owner.start()
    }

    private var terminal: WindowView? { owner.testSession?.windows.values.first { !$0.isHidden } }

    private var floats: [KoSchema.Float] { owner.testModel?.layout.layout.openSessions.first?.floats ?? [] }
    private var floatLayer: WindowView? { owner.testSession?.floatLayers.values.first }

    private var window: KoSchema.Window? { owner.testModel?.layout.layout.openSessions.first?.windows.first }

    // The server took the client's size and the owner placed what it sent.
    private func placed(_ description: String, _ condition: @escaping @MainActor (KoSchema.Window) -> Bool = { _ in true }) async throws {
        try await wait(description, within: 5) {
            guard let terminal = self.terminal, let window = self.window else { return false }
            return terminal.visualGeometryReady && condition(window)
        }
        owner.window.contentView?.layoutSubtreeIfNeeded()
    }

    private func snapshot(_ name: String, testName: String = #function) throws {
        let record = ProcessInfo.processInfo.environment["KIDO_VISUAL_RECORD"] == "1"
        let tiled = try XCTUnwrap(terminal).visualLayout
        let layout = floatLayer.flatMap { $0.hasFloats ? tiled + "\nfloats:\n" + $0.visualLayout : nil } ?? tiled
        if let failure = verifySnapshot(of: layout, as: .lines, named: name, record: record, testName: testName),
           !record || !failure.hasPrefix("Record mode is on.") { XCTFail(failure) }
    }

    private func chrome(_ pane: PaneID) throws -> PaneChrome {
        try XCTUnwrap(((terminal?.visualChromes ?? []) + (floatLayer?.visualChromes ?? [])).first { $0.pane == pane })
    }

    // The chrome rectangle in the terminal's coordinates, also for a float that lives in its own window.
    private func rect(_ pane: PaneID) throws -> CGRect {
        try XCTUnwrap(floatLayer?.visualFloatRect(pane) ?? chrome(pane).frame)
    }

    private func mouse(_ type: NSEvent.EventType, _ point: NSPoint, _ flags: NSEvent.ModifierFlags = []) throws -> NSEvent {
        let terminal = try XCTUnwrap(terminal)
        return try XCTUnwrap(NSEvent.mouseEvent(with: type, location: terminal.convert(point, to: nil), modifierFlags: flags, timestamp: 0,
                                                windowNumber: owner.window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
    }

    private func cell() throws -> CGSize { try XCTUnwrap(owner.testSession?.cell) }

    private func geometry(_ pane: PaneID) -> Geometry? {
        window.flatMap { window in
            (Layout(window).root.panes + Layout(floats: floats, active: nil).root.panes).first { $0.id == pane }?.geometry
        }
    }

    private func api(_ args: [String]) async throws -> String {
        let run = try await Child.run(tools.ko, ["api", "--server", dir] + args)
        XCTAssertEqual(run.status, 0, run.err)
        return run.out
    }

    // The snapshot tests after these assert an inactive app and hidden windows, so teardown puts both back.
    private func activate() {
        let policy = NSApp.activationPolicy(), owner = owner
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
        addTeardownBlock { @MainActor in
            owner?.window?.orderOut(nil)
            NSApp.setActivationPolicy(policy)
        }
    }


    private func addFloat(parent: String, cols: Int = 20, x: Int = 3, rows: Int = 6, printing: String? = nil) async throws {
        let text = try await api(["/layout"])
        var document = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
        document["panes"] = nil
        var layout = try XCTUnwrap(document["layout"] as? [String: Any])
        var sessions = try XCTUnwrap(layout["sessions"] as? [[String: Any]])
        var command: [String: Any] = ["type": "argv", "argv": ["/bin/sleep", "600"]]
        if let printing { command = ["type": "shell", "command": "printf '\\033]0;\(printing)\\007\(printing)\\n'; exec sleep 600"] }
        let float: [String: Any] = ["pane": ["new": ["parent": parent, "close": "on_exit", "command": command]], "border": true, "cols": cols, "rows": rows, "x": x, "y": 2]
        sessions[0]["floats"] = [float]
        layout["sessions"] = sessions
        document["layout"] = layout
        let draft = dir + "/float.json"
        try JSONSerialization.data(withJSONObject: document).write(to: URL(fileURLWithPath: draft))
        _ = try await api(["-X", "PUT", "--input", draft, "/layout"])
    }

    // koa's editor float: a running child of a running parent. Cmd-W on the key float closes the float and nothing else,
    // although the parent's view holds the main window's first responder.
    func testCmdWOnAKeyFloatClosesTheFloatAndKeepsItsParent() async throws {
        let parent = #"{"pane":{"new":{"command":{"type":"shell","command":"printf '\\033]0;PARENT\\007'; sleep 600"}}}}"#
        try await closeFloat(parent: parent, viaPage: false)
    }

    // The same with koa's page as the parent, and the float focused as window.ko.focus does it.
    func testCmdWOnAFloatFocusedByAWebviewParentClosesTheFloatAndKeepsItsParent() async throws {
        let toy = try WebviewToy(path: dir + "/toy.sock")
        try await toy.start()
        defer { toy.stop() }
        let script = "'\(tools.ko)' webview enter --path '/'; exec '\(tools.ko)' webview serve --socket '\(toy.path)'"
        let command = try String(decoding: JSONSerialization.data(withJSONObject: ["type": "shell", "command": script]), as: UTF8.self)
        try await closeFloat(parent: #"{"pane":{"new":{"command":\#(command)}}}"#, viaPage: true)
        XCTAssertNotNil(owner.testSession?.pane(PaneID(number: 1))?.webviewView, "the parent is a webview pane")
    }

    private func closeFloat(parent: String, viaPage: Bool) async throws {
        try await put(#"[{"name":"one","tree":\#(parent)},{"name":"two","tree":\#(sleep)}]"#)
        try await placed("two tabs") { _ in self.owner.testModel?.layout.layout.windows.count == 2 }
        try await addFloat(parent: "pane_1")
        try await placed("the float") { _ in self.floats.count == 1 }
        let float = try XCTUnwrap(floats.first?.pane)
        let session = try XCTUnwrap(owner.testSession)
        let host = try XCTUnwrap(session.pane(float)?.window as? FloatWindow)
        let first = try XCTUnwrap(session.pane(PaneID(number: 1)))
        if viaPage { try await wait("the page", within: 15) { first.webviewView?.browser.isLoading == false && first.webviewView?.browser.url != nil } }
        activate()
        owner.window.makeKeyAndOrderFront(nil)
        owner.window.makeFirstResponder(first.webviewView?.browser ?? first)
        if viaPage, let position = owner.projection.placements[float] {
            owner.perform(.jump(position))
        } else {
            host.makeKeyAndOrderFront(nil)
            host.makeFirstResponder(session.pane(float))
        }
        try await wait("the float is key", within: 5) { NSApp.keyWindow === host }
        let main = owner.window.firstResponder
        XCTAssertTrue(main === (first.webviewView?.browser ?? first), "the parent's view holds the main window's responder: \(String(describing: main))")
        let bar = NSMenu()
        bar.addItem(PaneCommand.menu)
        let saved = NSApp.mainMenu
        NSApp.mainMenu = bar
        addTeardownBlock { @MainActor in NSApp.mainMenu = saved }
        let event = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .command, timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: host.windowNumber, context: nil, characters: "w", charactersIgnoringModifiers: "w", isARepeat: false, keyCode: 13))
        NSApp.postEvent(event, atStart: true)
        NSApp.sendEvent(try XCTUnwrap(NSApp.nextEvent(matching: .keyDown, until: Date().addingTimeInterval(1), inMode: .default, dequeue: true)))
        try await wait("the close sheet", within: 5) { self.owner.preparedAlert != nil }
        XCTAssertEqual(owner.preparedAlert?.alert.messageText, "Close “sleep”?")
        owner.respondToAlert(.alertFirstButtonReturn)
        try await wait("the float is gone", within: 5) { self.owner.testModel?.pane(float) == nil }
        XCTAssertNotNil(owner.testModel?.pane(PaneID(number: 1)), "the parent stays")
        XCTAssertEqual(owner.testModel?.layout.layout.windows.count, 2)
    }

    func testTheCloseSheetOverADimmedFloatLight() async throws { try await closeSheet(dark: false, dragged: false) }

    func testTheCloseSheetOverADimmedFloatDark() async throws { try await closeSheet(dark: true, dragged: false) }

    // The float is dragged past the main window's edge; its sheet goes with it.
    func testTheCloseSheetOfAFloatDraggedPastTheMainWindowsEdge() async throws { try await closeSheet(dark: false, dragged: true) }

    // Switching tabs hides the float and ends its sheet; a later prompt is not blocked.
    func testSwitchingTabsKeepsTheSheetOfAFloat() async throws {
        try await put(#"[{"name":"one","tree":\#(sleep)},{"name":"two","tree":\#(sleep)}]"#)
        try await placed("two tabs") { _ in self.owner.testModel?.layout.layout.windows.count == 2 }
        try await addFloat(parent: "pane_1")
        try await placed("the float") { _ in self.floats.count == 1 }
        let float = try XCTUnwrap(floats.first?.pane)
        let session = try XCTUnwrap(owner.testSession)
        let host = try XCTUnwrap(session.pane(float)?.window as? FloatWindow)
        activate()
        owner.window.makeKeyAndOrderFront(nil)
        host.makeKeyAndOrderFront(nil)
        try await wait("the float is key", within: 5) { NSApp.keyWindow === host }
        session.paneCommand(.close, float)
        try await wait("the sheet", within: 5) { host.hostedSheet != nil }
        let sheet = try XCTUnwrap(host.hostedSheet)
        let other = try XCTUnwrap(owner.testModel?.layout.layout.windows.first { $0.id != self.window?.id })
        owner.perform(.jump(Snapshot.Position(session: try XCTUnwrap(owner.testModel?.layout.layout.openSessions.first?.id), window: other.id, pane: other.focus)))
        try await wait("the other tab is shown", within: 5) { session.windows[other.id]?.isHidden == false }
        XCTAssertTrue(host.hostedSheet === sheet)
        XCTAssertNotNil(owner.preparedAlert)
        XCTAssertTrue(host.isVisible)
        XCTAssertNotNil(owner.testModel?.pane(float), "the float stays")
    }

    private func closeSheet(dark: Bool, dragged: Bool, testName: String = #function) async throws {
        do {
            func tiled(_ text: String) -> String { #"{"pane":{"new":{"command":{"type":"shell","command":"printf '\#(text)\\n'; exec sleep 600"}}}}"# }
            try await put(#"[{"name":"w","tree":{"split":"h","children":[\#(tiled("MAIN PANE ONE")),\#(tiled("MAIN PANE TWO"))]}}]"#)
            try await placed("two panes") { Layout($0).root.panes.count == 2 }
            if dark {
                let changed = expectation(description: "appearance config changed")
                changed.assertForOverFulfill = false
                owner.runtime.onConfigChange = { [weak owner] in owner?.testSession?.updateColorScheme(); owner?.testSession?.updateBackground(); changed.fulfill() }
                owner.window.appearance = NSAppearance(named: .darkAqua)
                NSApp.appearance = NSAppearance(named: .darkAqua)
                await fulfillment(of: [changed], timeout: 20)
                addTeardownBlock { @MainActor [runtime = owner.runtime] in runtime.onConfigChange = {} }
            }
            try await addFloat(parent: "pane_2", cols: 90, x: 3, rows: 24, printing: "FLOAT TEXT")
            try await placed("the float") { _ in self.floats.count == 1 }
            let float = try XCTUnwrap(floats.first?.pane)
            let session = try XCTUnwrap(owner.testSession)
            let host = try XCTUnwrap(session.pane(float)?.window as? FloatWindow)
            activate()
            owner.window.makeKeyAndOrderFront(nil)
            host.makeKeyAndOrderFront(nil)
            try await wait("the float is key", within: 5) { NSApp.keyWindow === host }
            try await wait("the float's title", within: 5) { self.owner.projection.items[float]?.item.rowTitle == "FLOAT TEXT" }
            if dragged {
                let terminal = try XCTUnwrap(floatLayer), frame = try rect(float)
                let start = NSPoint(x: frame.midX, y: frame.minY + 4), end = NSPoint(x: start.x + 500, y: start.y)
                terminal.visualBeginDrag(float, try mouse(.leftMouseDown, start))
                terminal.mouseDragged(with: try mouse(.leftMouseDragged, end))
                terminal.mouseUp(with: try mouse(.leftMouseUp, end))
                try await wait("the float is past the main window's edge", within: 5) { host.frame.maxX > self.owner.window.frame.maxX + 100 && !session.editing() }
            }
            session.paneCommand(.close, float)
            try await wait("the sheet", within: 5) { host.hostedSheet != nil }
            let sheet = try XCTUnwrap(host.hostedSheet)
            XCTAssertNil(owner.window.attachedSheet, "the main window has no sheet")
            XCTAssertEqual(owner.preparedAlert?.alert.messageText, "Close “FLOAT TEXT”?")
            let drawn = host.frame.insetBy(dx: FloatWindow.margin, dy: FloatWindow.margin)
            XCTAssertEqual(sheet.frame.midX, drawn.midX, accuracy: 1, "centred on the float's frame")
            XCTAssertTrue(sheet.frame.maxY <= drawn.maxY && sheet.frame.maxY > drawn.minY, "the sheet's top is inside the float's frame: \(sheet.frame) in \(drawn)")
            let displayed = try XCTUnwrap(terminal).displayedPanes.filter { $0.pane != float }
            try await wait("the key sheet keeps its float's paper focus", within: 5) { NSApp.keyWindow === sheet && OwnerWindow.inputWindow === host && self.floatLayer?.visualChromes.first { $0.pane == float }?.treatment == .plain }
            XCTAssertTrue(displayed.allSatisfy(\.shiftedBackground), "the sheet is key, so every main-window tiled pane has shifted paper")
            let floatPane = try XCTUnwrap(session.pane(float))
            XCTAssertFalse(floatPane.visualSurfaceFocused, "the sheet owns keyboard input, so the float cursor is hollow")
            let frame = expectation(description: "the float presents its unfocused cursor")
            floatPane.visualFrame { _ in frame.fulfill() }
            await fulfillment(of: [frame], timeout: 10)
            let record = ProcessInfo.processInfo.environment["KIDO_VISUAL_RECORD"] == "1"
            let terminal = try XCTUnwrap(terminal)
            let main = owner.window.convertToScreen(terminal.convert(terminal.bounds, to: nil)), union = main.union(host.frame)
            let base = familyImage(of: terminal, hosts: [host], extend: true)
            let frameView = try XCTUnwrap(sheet.contentView?.superview)
            let rep = try XCTUnwrap(frameView.bitmapImageRepForCachingDisplay(in: frameView.bounds))
            frameView.cacheDisplay(in: frameView.bounds, to: rep)
            let image = NSImage(size: base.size)
            image.lockFocus()
            base.draw(in: CGRect(origin: .zero, size: base.size))
            NSImage(size: rep.size, flipped: false) { _ in rep.draw(); return true }.draw(in: CGRect(x: sheet.frame.minX - union.minX, y: sheet.frame.minY - union.minY, width: sheet.frame.width, height: sheet.frame.height))
            image.unlockFocus()
            if let failure = verifySnapshot(of: image, as: .pixels, named: "sheet", record: record, testName: testName),
               !record || !failure.hasPrefix("Record mode is on.") { XCTFail(failure) }
            XCTAssertEqual(try chrome(float).treatment, .plain, "the key sheet keeps the float's pure paper without a stroke")
            owner.window.makeKeyAndOrderFront(nil)
            try await wait("the main window is key", within: 5) { NSApp.keyWindow === self.owner.window }
            terminal.focus(PaneID(number: 2))
            terminal.updateFocusTreatment()
            XCTAssertTrue(displayed.filter { $0.pane == PaneID(number: 2) }.allSatisfy { !$0.shiftedBackground }, "the clicked pane of the main window looks focused after a click on it, the sheet still open")
            XCTAssertNotNil(host.hostedSheet, "the float's sheet stays open")
            owner.respondToAlert(.alertSecondButtonReturn)
            try await wait("the sheet is gone", within: 5) { host.hostedSheet == nil }
            XCTAssertNotNil(owner.testModel?.pane(float))
        }
    }

    func testTheMainWindowSheetKeepsThePanePaperButNotItsCursor() async throws {
        try await put(#"[{"name":"w","tree":{"split":"h","children":[\#(sleep),\#(sleep)]}}]"#)
        try await placed("two panes") { Layout($0).root.panes.count == 2 }
        let session = try XCTUnwrap(owner.testSession)
        let pane = try XCTUnwrap(session.pane(PaneID(number: 1)))
        activate()
        owner.window.makeKeyAndOrderFront(nil)
        try XCTUnwrap(terminal).focus(pane.pane)
        try await wait("the main window has keyboard focus", within: 5) { NSApp.keyWindow === self.owner.window && pane.visualSurfaceFocused }
        session.paneCommand(.close, pane.pane)
        try await wait("the main window's sheet is key", within: 5) {
            guard let sheet = self.owner.window.attachedSheet else { return false }
            return NSApp.keyWindow === sheet && OwnerWindow.inputWindow === self.owner.window && !pane.visualSurfaceFocused
        }
        XCTAssertTrue(OwnerWindow.focusedPane === pane)
        XCTAssertFalse(pane.shiftedBackground, "the key sheet keeps the active tiled pane's pure paper")
        XCTAssertFalse(pane.visualSurfaceFocused, "keyboard input goes to the sheet, so the terminal cursor is hollow")
        XCTAssertTrue(try XCTUnwrap(session.pane(PaneID(number: 2))).shiftedBackground)
        owner.respondToAlert(.alertSecondButtonReturn)
        try await wait("the main window's sheet is gone", within: 5) { self.owner.window.attachedSheet == nil }
    }

    func testAFloatOverASplitPanesKoaIsShownWithBothPanes() async throws {
        try await put(#"[{"name":"w","tree":{"split":"h","children":[\#(sleep),\#(sleep)]}}]"#)
        try await placed("two panes") { Layout($0).root.panes.count == 2 }
        try await addFloat(parent: "pane_2")
        try await placed("the float") { _ in self.floats.count == 1 }
        let float = try XCTUnwrap(floats.first?.pane)
        let session = try XCTUnwrap(owner.testModel?.layout.layout.openSessions.first?.id), id = try XCTUnwrap(window).id
        owner.perform(.jump(Snapshot.Position(session: session, window: id, pane: float)))
        try await wait("the float is selected", within: 5) { self.owner.testModel?.selection.pane == float }
        await mainQueueFence()
        let shown = (try XCTUnwrap(terminal).displayedPanes + XCTUnwrap(floatLayer).displayedPanes).map(\.pane)
        XCTAssertEqual(Set(shown), [PaneID(number: 1), PaneID(number: 2), float], "the float is shown with both panes; none is replaced")
        XCTAssertEqual(owner.testModel?.layout.layout.windows.count, 1)
    }

    func testADragOfAChildWindowFloatWritesItsPosition() async throws {
        try await put(#"[{"name":"w","tree":{"split":"h","children":[\#(sleep),\#(sleep)]}}]"#)
        try await placed("two panes") { Layout($0).root.panes.count == 2 }
        let body = dir + "/child.json"
        try #"{"parent":"pane_2","command":{"type":"argv","argv":["/bin/sleep","600"]}}"#.write(toFile: body, atomically: true, encoding: .utf8)
        let created = try await api(["-X", "POST", "--input", body, "/panes"])
        let child = try JSONDecoder().decode(Snapshot.Position.self, from: Data(created.utf8))
        try await addFloat(parent: child.pane.description)
        let source = { self.owner.testModel?.layout.layout.openSessions.first?.floats.first }
        try await wait("the child's float", within: 5) { source() != nil }
        let float = try XCTUnwrap(source())
        owner.perform(.jump(child))
        try await wait("the child is shown in its own window", within: 5) {
            let displayed = (self.terminal?.displayedPanes ?? []) + (self.floatLayer?.displayedPanes ?? [])
            return self.owner.testModel?.selection.pane == child.pane && displayed.contains { $0.pane == float.pane }
        }
        let terminal = try XCTUnwrap(floatLayer), cell = try cell()
        let frame = try rect(float.pane)
        XCTAssertEqual(frame.minX, CGFloat(float.x) * cell.width, accuracy: cell.width + 6, "the float lies at its own window's position")
        let start = NSPoint(x: frame.midX, y: frame.minY + 4)
        terminal.visualBeginDrag(float.pane, try mouse(.leftMouseDown, start))
        let end = NSPoint(x: start.x + 2 * cell.width, y: start.y + 8 * cell.height)
        terminal.mouseDragged(with: try mouse(.leftMouseDragged, end))
        terminal.mouseUp(with: try mouse(.leftMouseUp, end))
        let expected = [float.x + 2, float.y + 8]
        try await wait("the child window has the new position", within: 5) {
            guard let moved = source() else { return false }
            return [moved.x, moved.y] == expected
        }
    }

    func testSplitZoomFloat() async throws {
        try await put(#"[{"name":"w","tree":{"split":"h","children":[{"split":"v","children":[\#(sleep),\#(sleep)]},{"split":"v","children":[\#(sleep),\#(sleep)]}]}}]"#)
        try await placed("four panes") { Layout($0).root.panes.count == 4 }
        try snapshot("2x2")

        let session = try XCTUnwrap(owner.testSession)
        session.paneCommand(.zoom, PaneID(number: 1))
        try await placed("zoom") { $0.zoom == PaneID(number: 1) }
        XCTAssertEqual(terminal?.displayedPanes.filter { !$0.isHidden }.map(\.pane), [PaneID(number: 1)])
        try snapshot("zoom")
        session.paneCommand(.zoom, PaneID(number: 1))
        try await placed("the zoom ended") { $0.zoom == nil }

        session.edit(.float(KoSchema.EditFloat(cols: 35, pane: PaneID(number: 4), rows: 10, x: 5, y: 0)), nil)
        try await placed("floating layout") { _ in self.floats.map(\.pane) == [PaneID(number: 4)] }
        XCTAssertTrue(floatLayer?.visualLayout.contains("float pane_4") == true)
        let top = try rect(PaneID(number: 4)).minY
        XCTAssertGreaterThanOrEqual(top, 0.5, "a float in the first row stays below the separator")
        try snapshot("float-top")

        let float = PaneID(number: 4)
        let terminal = try XCTUnwrap(floatLayer)
        let host = try XCTUnwrap(session.pane(float)?.window as? FloatWindow)
        (owner.window as? OwnerWindow)?.focusChanged = { [weak session] _, _ in session?.views.forEach { $0.updateFocusTreatment() } }
        session.selectPane(float)
        try await wait("float is active", within: 5) { terminal.active == float }
        host.testInput(false)
        (owner.window as? OwnerWindow)?.testInput(true)
        terminal.focus(float)
        XCTAssertEqual(try chrome(float).treatment, .overlay, "with the main window key, the last-active float keeps the overlay")
        NotificationCenter.default.post(name: NSWindow.didResignKeyNotification, object: owner.window)
        await mainQueueFence()
        XCTAssertEqual(try chrome(float).treatment, .overlay)
        try snapshot("float-window-not-key")
        NotificationCenter.default.post(name: NSWindow.didBecomeKeyNotification, object: owner.window)
        XCTAssertEqual(try chrome(float).treatment, .overlay)
        host.testInput(true)
        (owner.window as? OwnerWindow)?.testInput(false)
        terminal.updateFocusTreatment()
        XCTAssertEqual(try chrome(float).treatment, .plain, "the float that has the keyboard has no stroke")
    }

    func testADividerDragIsOneResizeOfTheTwoNeighbours() async throws {
        try await put(#"[{"name":"w","tree":{"split":"h","children":[\#(sleep),\#(sleep),\#(sleep)]}}]"#)
        try await placed("three panes") { Layout($0).root.panes.count == 3 }
        try snapshot("before")
        let first = try XCTUnwrap(geometry(PaneID(number: 1))), third = try XCTUnwrap(geometry(PaneID(number: 3)))
        let left = try rect(PaneID(number: 1)), right = try rect(PaneID(number: 2))
        let terminal = try XCTUnwrap(terminal)
        let start = NSPoint(x: (left.maxX + right.minX) / 2, y: left.midY)
        XCTAssertTrue(terminal.hitTest(terminal.convert(start, to: terminal.superview)) === terminal, "the divider takes the press")
        let step = try cell().width
        terminal.mouseDown(with: try mouse(.leftMouseDown, start))
        for cells in 1...6 { terminal.mouseDragged(with: try mouse(.leftMouseDragged, NSPoint(x: start.x + CGFloat(cells) * step, y: start.y))) }
        terminal.mouseUp(with: try mouse(.leftMouseUp, NSPoint(x: start.x + 6 * step, y: start.y)))
        try await placed("the first pane is six cells wider") { _ in self.geometry(PaneID(number: 1))?.width == first.width + 6 }
        try await wait("the edits settled", within: 5) { self.owner.testSession?.editing() == false }
        XCTAssertEqual(geometry(PaneID(number: 3)), third, "the drag moves one divider")
        XCTAssertTrue(terminal.displayedPanes.allSatisfy { !$0.visualResizeIntent }, "the settled layout ends the resize intent")
        try snapshot("after")
    }

    func testAFloatDragHoldsItsFrameUntilTheLayoutShowsIt() async throws {
        let new = String(sleep.dropFirst(8).dropLast())
        try await put(#"[{"name":"w","tree":\#(sleep)}]"#, floats: #"[{"pane":\#(new),"x":4,"y":3,"cols":30,"rows":8}]"#)
        try await placed("the float") { _ in self.floats.count == 1 }
        try snapshot("before")
        let float = PaneID(number: 2)
        let frame = try rect(float)
        let start = NSPoint(x: frame.midX, y: frame.minY + 4)
        let terminal = try XCTUnwrap(floatLayer)
        let cell = try cell()
        terminal.visualBeginDrag(float, try mouse(.leftMouseDown, start))
        XCTAssertTrue(terminal.visualPaneDragging)
        let end = NSPoint(x: start.x + 5 * cell.width, y: start.y + 8 * cell.height)
        terminal.mouseDragged(with: try mouse(.leftMouseDragged, NSPoint(x: start.x + 2 * cell.width, y: start.y + cell.height)))
        terminal.mouseDragged(with: try mouse(.leftMouseDragged, end))
        terminal.mouseUp(with: try mouse(.leftMouseUp, end))
        let moved = try rect(float)
        XCTAssertEqual(moved.minX, frame.minX + 5 * cell.width, accuracy: 0.5, "the released float keeps the drag's frame")
        try await placed("the server moved the float") { _ in self.floats.first.map { [$0.x, $0.y] } == [9, 11] }
        try await wait("the edits settled", within: 5) { self.owner.testSession?.editing() == false }
        XCTAssertEqual(try rect(float), moved, "the frame of the settled layout is the drag's frame")
        try snapshot("after")
    }

    private var floatPanes: String {
        let new = String(sleep.dropFirst(8).dropLast())
        return #"[{"pane":\#(new),"x":4,"y":3,"cols":20,"rows":6}]"#
    }

    private func floatWindow() -> String {
        return #"[{"name":"w","tree":{"split":"h","children":[\#(sleep),\#(sleep)]}}]"#
    }

    func testAFloatDroppedOnATiledPaneEdgeDocksThere() async throws {
        owner.window.orderFront(nil)
        try await put(floatWindow(), floats: floatPanes)
        try await placed("the float") { _ in self.floats.count == 1 }
        let terminal = try XCTUnwrap(floatLayer), float = PaneID(number: 3)
        let target = try rect(PaneID(number: 1)), grip = try rect(float)
        let start = NSPoint(x: grip.midX, y: grip.minY + 4)
        let end = NSPoint(x: target.minX + 2, y: target.midY)
        terminal.visualBeginDrag(float, try mouse(.leftMouseDown, start))
        terminal.mouseDragged(with: try mouse(.leftMouseDragged, end, .option))
        XCTAssertNil(terminal.visualGhost, "a float's drag never shows the ghost")
        let bar = try XCTUnwrap(self.terminal?.visualPreview.rect, "the insertion bar shows over the target")
        XCTAssertEqual(bar.minX, target.minX, accuracy: 0.5)
        let dragged = try rect(float)
        terminal.mouseUp(with: try mouse(.leftMouseUp, end, .option))
        XCTAssertEqual(owner.testSession?.editing(), true, "the dock edit is in flight")
        XCTAssertEqual(try rect(float), dragged, "the released float holds its frame while the dock is in flight")
        try await placed("the float docked left of the first pane") { self.floats.isEmpty && Layout($0).root.panes.map(\.id.number) == [3, 1, 2] }
        XCTAssertNotEqual(try rect(float), dragged, "the docked pane takes its tile")
    }

    func testAFloatOffersTheOtherWindowsPaneEdgeLight() async throws { try await crossWindowBar(dark: false) }
    func testAFloatOffersTheOtherWindowsPaneEdgeDark() async throws { try await crossWindowBar(dark: true) }

    private func crossWindowBar(dark: Bool, testName: String = #function) async throws {
        func tiled(_ text: String) -> String { #"{"pane":{"new":{"command":{"type":"shell","command":"printf '\#(text)\\n'; exec sleep 600"}}}}"# }
        let pane = String(tiled("nvim Draft for @ko").dropFirst(8).dropLast())
        try await put(#"[{"name":"source","tree":{"split":"h","children":[\#(tiled("make checks")),\#(tiled("koa @ko"))]}},{"name":"receiver","tree":{"split":"h","children":[\#(tiled("git log --oneline")),\#(tiled("@review reading the diff"))]}}]"#, floats: #"[{"pane":\#(pane),"x":20,"y":8,"cols":30,"rows":8}]"#)
        try await placed("the source float") { _ in self.floats.count == 1 }
        let receiver = privateOwner(host: .local, connection: owner.connection, runtime: owner.runtime, start: false)
        receiver.connection.testServerDir = dir
        addTeardownBlock { @MainActor in receiver.close() }
        receiver.start()
        try await wait("the receiver connects", within: 5) { receiver.testSession != nil && receiver.testBanner.isHidden }
        WindowOwner.reconcileFloats([owner, receiver])
        receiver.perform(.jump(.init(session: SessionID(number: 1), window: WindowID(number: 2), pane: PaneID(number: 3))))
        try await wait("the receiving window is selected", within: 5) { receiver.testModel?.selection.pane == PaneID(number: 3) }
        owner.window.orderFront(nil)
        receiver.window.orderFront(nil)
        receiver.window.setContentSize(try XCTUnwrap(owner.window.contentView).bounds.size)
        receiver.window.setFrameOrigin(CGPoint(x: owner.window.frame.minX + 730, y: owner.window.frame.minY))
        if dark {
            let changed = expectation(description: "dark appearance config changed")
            changed.assertForOverFulfill = false
            owner.runtime.onConfigChange = { [weak owner, weak receiver] in
                owner?.updateColorScheme()
                owner?.testSession?.updateBackground()
                receiver?.updateColorScheme()
                receiver?.testSession?.updateBackground()
                changed.fulfill()
            }
            owner.window.appearance = NSAppearance(named: .darkAqua)
            receiver.window.appearance = NSAppearance(named: .darkAqua)
            NSApp.appearance = NSAppearance(named: .darkAqua)
            await fulfillment(of: [changed], timeout: 20)
            addTeardownBlock { @MainActor [runtime = owner.runtime] in runtime.onConfigChange = {} }
        }
        let source = try XCTUnwrap(floatLayer)
        let destination = try XCTUnwrap(receiver.testSession?.windows[WindowID(number: 2)])
        try await wait("the destination is placed", within: 5) { destination.visualGeometryReady }
        let host = try XCTUnwrap(owner.testSession?.pane(PaneID(number: 5))?.window as? FloatWindow)
        activate()
        host.makeKeyAndOrderFront(nil)
        try await wait("the dragged float is key", within: 5) { NSApp.keyWindow === host }
        for (session, number, text) in [(try XCTUnwrap(owner.testSession), 1, "make checks"),
                                        (try XCTUnwrap(owner.testSession), 2, "koa @ko"),
                                        (try XCTUnwrap(owner.testSession), 5, "nvim Draft for @ko"),
                                        (try XCTUnwrap(receiver.testSession), 3, "git log --oneline"),
                                        (try XCTUnwrap(receiver.testSession), 4, "@review reading the diff")] {
            try await wait("the pane text is ready", within: 5) {
                session.pane(PaneID(number: UInt32(number))).map { self.surfaceText($0).contains(text) } == true
            }
        }
        let target = try XCTUnwrap(destination.visualChromes.first { $0.pane == PaneID(number: 3) })
        let end = receiver.window.convertPoint(toScreen: target.convert(CGPoint(x: 8, y: target.bounds.midY), to: nil))
        let start = host.convertPoint(toScreen: host.content.convert(CGPoint(x: host.content.chrome.midX, y: host.content.chrome.minY + 12), to: nil))
        func event(_ type: NSEvent.EventType, _ point: CGPoint) throws -> NSEvent {
            try XCTUnwrap(NSEvent.mouseEvent(with: type, location: host.convertPoint(fromScreen: point), modifierFlags: .option,
                                             timestamp: 0, windowNumber: host.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
        }
        source.visualBeginDrag(PaneID(number: 5), try event(.leftMouseDown, start))
        source.continueDrag(try event(.leftMouseDragged, end))
        defer { source.cancelDrag() }
        XCTAssertNil(source.visualPreview.rect)
        XCTAssertNotNil(destination.visualPreview.rect)
        XCTAssertNil(source.visualGhost)
        let floatPane = try XCTUnwrap(owner.testSession?.pane(PaneID(number: 5)))
        try await wait("the drag owns keyboard input", within: 5) { !floatPane.visualSurfaceFocused }
        await presentedFrame(floatPane)
        let parts: [(NSView, CGRect)] = [try XCTUnwrap(terminal), destination, host.content].map { view in
            (view, view.window!.convertToScreen(view.convert(view.bounds, to: nil)))
        }
        let area = parts.reduce(CGRect.null) { $0.union($1.1) }
        let image = NSImage(size: area.size)
        image.lockFocus()
        (dark ? NSColor(white: 0.17, alpha: 1) : NSColor(white: 0.78, alpha: 1)).setFill()
        CGRect(origin: .zero, size: area.size).fill()
        for (view, frame) in parts {
            familyImage(of: view, hosts: []).draw(in: frame.offsetBy(dx: -area.minX, dy: -area.minY))
        }
        image.unlockFocus()
        let record = ProcessInfo.processInfo.environment["KIDO_VISUAL_RECORD"] == "1"
        if let failure = verifySnapshot(of: image, as: .pixels, named: "other-window-bar", record: record, testName: testName),
           !record || !failure.hasPrefix("Record mode is on.") { XCTFail(failure) }
    }

    func testAFloatDraggedByItsFrameOnlyMoves() async throws {
        try await put(floatWindow(), floats: floatPanes)
        try await placed("the float") { _ in self.floats.count == 1 }
        let terminal = try XCTUnwrap(floatLayer), float = PaneID(number: 3)
        let first = try rect(PaneID(number: 1)), second = try rect(PaneID(number: 2))
        for end in [NSPoint(x: first.minX + 2, y: first.midY), NSPoint(x: second.maxX - 2, y: second.midY)] {
            let home = try rect(float), before = try XCTUnwrap(floats.first)
            let start = NSPoint(x: home.midX, y: home.minY + 4)
            terminal.visualBeginDrag(float, try mouse(.leftMouseDown, start))
            terminal.mouseDragged(with: try mouse(.leftMouseDragged, end))
            XCTAssertNil(self.terminal?.visualPreview.rect, "a frame drag shows no insertion bar")
            XCTAssertNotEqual(try rect(float).origin, home.origin, "the float follows the drag")
            terminal.mouseUp(with: try mouse(.leftMouseUp, end))
            try await placed("the float moved, not docked") {
                self.floats.count == 1 && Layout($0).root.panes.filter { $0.layer == .tiled }.map(\.id.number) == [1, 2]
                    && self.floats.first.map { [$0.x, $0.y] } != [before.x, before.y]
            }
            try await wait("the edits settled", within: 5) { self.owner.testSession?.editing() == false }
            XCTAssertNotEqual(floats.first.map { [$0.x, $0.y] }, [before.x, before.y], "the move stays after settling")
        }
    }

    func testATiledPaneDroppedOverNoTargetPopsOutAtTheGhost() async throws {
        try await put(floatWindow(), floats: floatPanes)
        try await placed("the float") { _ in self.floats.count == 1 }
        let terminal = try XCTUnwrap(terminal), cell = try cell(), source = PaneID(number: 2)
        let frame = try rect(source)
        let grip = try chrome(source).toolbarFrame.minX + 16
        let start = NSPoint(x: frame.minX + grip, y: frame.minY + 14)
        let inside = NSPoint(x: start.x - 2 * cell.width, y: start.y + 3 * cell.height)
        terminal.visualBeginDrag(source, try mouse(.leftMouseDown, start))
        terminal.mouseDragged(with: try mouse(.leftMouseDragged, inside))
        XCTAssertNil(terminal.visualGhost, "the source pane is a cancel zone")
        XCTAssertNil(terminal.visualPreview.rect)
        let revision = try XCTUnwrap(owner.testModel?.layout.revision)
        terminal.mouseUp(with: try mouse(.leftMouseUp, inside))
        XCTAssertEqual(owner.testSession?.editing(), false, "a drop on the source sends no edit")
        XCTAssertEqual(owner.testModel?.layout.revision, revision)

        let over = try rect(PaneID(number: 3))
        let end = NSPoint(x: over.midX, y: over.midY)
        terminal.visualBeginDrag(source, try mouse(.leftMouseDown, start))
        terminal.mouseDragged(with: try mouse(.leftMouseDragged, end))
        let ghost = try XCTUnwrap(terminal.visualGhost, "over a float the ghost shows")
        XCTAssertNil(terminal.visualPreview.rect)
        XCTAssertEqual(ghost.minX, end.x - grip, accuracy: 8, "the pointer keeps the grip's place in the ghost")
        XCTAssertEqual(ghost.minY, end.y - 14, accuracy: 0.5)
        for (name, appearance) in [("light", NSAppearance.Name.aqua), ("dark", .darkAqua)] {
            terminal.visualGhostView.appearance = NSAppearance(named: appearance)
            let record = ProcessInfo.processInfo.environment["KIDO_VISUAL_RECORD"] == "1"
            if let failure = verifySnapshot(of: terminal.visualGhostView, as: .pixels, named: "ghost-\(name)", record: record),
               !record || !failure.hasPrefix("Record mode is on.") { XCTFail(failure) }
        }
        terminal.mouseUp(with: try mouse(.leftMouseUp, end))
        try await placed("the pane floats") { _ in self.floats.map(\.pane).contains(source) }
        let float = try XCTUnwrap(floats.first { $0.pane == source })
        XCTAssertGreaterThanOrEqual(float.cols, 20)
        XCTAssertGreaterThanOrEqual(float.rows, 6)
        let after = try rect(source)
        XCTAssertEqual(after.minX, ghost.minX, accuracy: cell.width, "the float appears where the ghost was")
        XCTAssertEqual(after.minY, ghost.minY, accuracy: cell.height)
        try await wait("the float is the active pane", within: 5) { self.owner.testModel?.selection.pane == source }
    }

    func testAFloatThatLeavesAndReturnsWithoutMovingSendsNothing() async throws {
        owner.window.orderFront(nil)
        let new = String(sleep.dropFirst(8).dropLast())
        try await put(#"[{"name":"w","tree":{"split":"h","children":[\#(sleep),\#(sleep)]}}]"#, floats: #"[{"pane":\#(new),"x":20,"y":12,"cols":20,"rows":6}]"#)
        try await placed("the float") { _ in self.floats.count == 1 }
        let terminal = try XCTUnwrap(floatLayer), float = PaneID(number: 3)
        let target = try rect(PaneID(number: 1)), home = try rect(float)
        let start = NSPoint(x: home.midX, y: home.minY + 4)
        terminal.visualBeginDrag(float, try mouse(.leftMouseDown, start))
        terminal.mouseDragged(with: try mouse(.leftMouseDragged, NSPoint(x: target.minX + 2, y: target.midY), .option))
        XCTAssertNotNil(self.terminal?.visualPreview.rect)
        let revision = try XCTUnwrap(owner.testModel?.layout.revision)
        terminal.mouseDragged(with: try mouse(.leftMouseDragged, start))
        XCTAssertNil(self.terminal?.visualPreview.rect, "back within 4pt of the start the bar is gone")
        terminal.mouseUp(with: try mouse(.leftMouseUp, start))
        XCTAssertEqual(owner.testSession?.editing(), false)
        XCTAssertEqual(owner.testModel?.layout.revision, revision)
        XCTAssertEqual(try rect(float).minX, home.minX, accuracy: 0.5)
    }

    func testOptionOverATargetForcesThePopOut() async throws {
        try await put(#"[{"name":"w","tree":{"split":"h","children":[\#(sleep),\#(sleep)]}}]"#)
        try await placed("two panes") { Layout($0).root.panes.count == 2 }
        let terminal = try XCTUnwrap(terminal), source = PaneID(number: 2)
        let from = try rect(source), over = try rect(PaneID(number: 1))
        let start = NSPoint(x: from.midX, y: from.midY), end = NSPoint(x: over.midX, y: over.midY)
        terminal.visualBeginDrag(source, try mouse(.leftMouseDown, start))
        terminal.mouseDragged(with: try mouse(.leftMouseDragged, end))
        XCTAssertNotNil(terminal.visualPreview.rect, "without Option the pane under the pointer is a target")
        XCTAssertNil(terminal.visualGhost)
        terminal.mouseDragged(with: try mouse(.leftMouseDragged, end, .option))
        XCTAssertNil(terminal.visualPreview.rect, "Option shows the ghost instead of the bar")
        XCTAssertNotNil(terminal.visualGhost)
        terminal.mouseUp(with: try mouse(.leftMouseUp, end, .option))
        try await placed("the pane floats, no swap") { self.floats.map(\.pane) == [source] && Layout($0).root.panes.filter { $0.layer == .tiled }.map(\.id.number) == [1] }
    }

    func testTheLastTiledPaneNeverShowsTheGhost() async throws {
        try await put(#"[{"name":"w","tree":\#(sleep)}]"#)
        try await placed("one pane") { Layout($0).root.panes.count == 1 }
        let terminal = try XCTUnwrap(terminal), source = PaneID(number: 1)
        let frame = try rect(source)
        let start = NSPoint(x: frame.midX, y: frame.midY), end = NSPoint(x: frame.midX + 40, y: frame.midY + 40)
        terminal.visualBeginDrag(source, try mouse(.leftMouseDown, start))
        terminal.mouseDragged(with: try mouse(.leftMouseDragged, end, .option))
        XCTAssertNil(terminal.visualGhost)
        XCTAssertNil(terminal.visualPreview.rect)
        terminal.mouseUp(with: try mouse(.leftMouseUp, end, .option))
        XCTAssertTrue(floats.isEmpty == true)
    }

    func testADroppedPaneSwapsWithThePaneUnderIt() async throws {
        try await put(#"[{"name":"w","tree":{"split":"h","children":[\#(sleep),\#(sleep)]}}]"#)
        try await placed("two panes") { Layout($0).root.panes.count == 2 }
        let terminal = try XCTUnwrap(terminal)
        let from = try rect(PaneID(number: 1)), to = try rect(PaneID(number: 2))
        terminal.visualBeginDrag(PaneID(number: 1), try mouse(.leftMouseDown, NSPoint(x: from.midX, y: from.midY)))
        terminal.mouseDragged(with: try mouse(.leftMouseDragged, NSPoint(x: to.midX, y: to.midY)))
        terminal.mouseUp(with: try mouse(.leftMouseUp, NSPoint(x: to.midX, y: to.midY)))
        try await placed("swapped") { Layout($0).root.panes.map(\.id.number) == [2, 1] }
        try snapshot("swapped")
    }
}

