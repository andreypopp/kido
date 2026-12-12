import AppKit
import GhosttyKit
import SidebarFeed
import PaneGeometry
import XCTest
import KoModel
import SnapshotTesting
@testable import Kido

@MainActor final class ClosingUXTests: VisualTestCase {
    private func mouse(_ type: NSEvent.EventType, at point: NSPoint, in window: NSWindow) -> NSEvent {
        if type == .mouseEntered || type == .mouseExited {
            return NSEvent.enterExitEvent(with: type, location: point, modifierFlags: [], timestamp: 0,
                windowNumber: window.windowNumber, context: nil, eventNumber: 1, trackingNumber: 0, userData: nil)!
        }
        return NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber,
                                 context: nil, eventNumber: 1, clickCount: 1, pressure: 0)!
    }
    private func click(_ button: NSButton) throws {
        let window = try XCTUnwrap(button.window)
        let point = button.convert(NSPoint(x: button.bounds.midX, y: button.bounds.midY), to: nil)
        let root = try XCTUnwrap(window.contentView?.superview)
        let hit = try XCTUnwrap(root.hitTest(root.convert(point, from: nil)))
        XCTAssertTrue(hit === button)
        // AppKit's button tracking does not dispatch actions in these hidden windows.
        // Hit testing pins the slot; performClick exercises its native target/action.
        button.performClick(nil)
    }

    func testProgramCloseMockupStates() async throws {
        let dir = try await koLaunched()
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: NSPasteboard(name: .init(UUID().uuidString))))
        let connection = Connection(host: .local)
        connection.testServerDir = dir
        let owner = privateOwner(host: .local, connection: connection, runtime: runtime, start: false)
        addTeardownBlock { @MainActor in owner.close(); connection.close() }
        owner.start()
        try await wait("owner ready") { owner.connection.model?.panes.isEmpty == false && owner.testClient != nil }
        let client = try XCTUnwrap(owner.testClient)
        let initial = try client.model()
        let root = try XCTUnwrap(initial.panes.first?.id)
        let current = try XCTUnwrap(initial.layout.layout.openSessions.first)
        _ = try client.edit(.addWindow(.init(after: current.windows[0].id, new: .init(parent: root), session: current.id)))
        try await wait("cross-window child") { connection.model?.panes.contains { $0.parent == root } == true }
        var model = try XCTUnwrap(connection.model)
        let index = try XCTUnwrap(model.panes.firstIndex { $0.id == root })
        model.panes[index].inbox = true
        model.panes[index].status = .init(kind: .host(.init(pane: .program(.init()))), programStatus: .init(records: [.idle(.init(closeable: true, id: ""))], serial: 1), since: 0, title: "konfigure")
        owner.window.setFrameOrigin(NSPoint(x: -10000, y: -10000))
        owner.window.orderFront(nil)
        let key = Connection.CloseKey(instance: ServerInstance(model.instance), pane: root)
        for side in ["light", "dark"] {
            owner.window.appearance = NSAppearance(named: side == "light" ? .aqua : .darkAqua)
            for name in ["force", "force-children", "pending", "cross-window-child"] {
                var shown = model
                if name == "force" {
                    shown.panes.removeAll { $0.id != root }
                    var session = try XCTUnwrap(shown.layout.layout.openSessions.first)
                    session.windows.removeAll { !$0.panes.contains(root) }
                    shown.layout.layout.sessions[0] = .open(session)
                }
                connection.testReadyDirectory(shown)
                owner.testReceive(try XCTUnwrap(Snapshot(model: shown, marks: shown.runtimeMarks)))
                if name == "pending", let intent = connection.beginClose(key) { connection.finishClose(key, id: intent, state: .queued) }
                owner.confirmClose(.pane(root), name: "konfigure", force: name.hasPrefix("force"))
                let alert = try XCTUnwrap(owner.preparedAlert?.alert)
                let image = try await sheetImage(alert, attachedTo: owner.window)
                checkSnapshot { verifySnapshot(of: image, as: .pixels, named: "\(side)-\(name)", record: $0) }
                owner.respondToAlert(.alertSecondButtonReturn)
                if let intent = connection.closeIntents[key] { _ = connection.refuseClose(key, id: intent.id) }
            }
        }
    }

    func testCloseConfirmsCrossWindowChildBeforeSending() async throws {
        let dir = try await koLaunched()
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: NSPasteboard(name: .init(UUID().uuidString))))
        let connection = Connection(host: .local)
        connection.testServerDir = dir
        let owner = privateOwner(host: .local, connection: connection, runtime: runtime, start: false)
        addTeardownBlock { @MainActor in owner.close(); connection.close() }
        owner.start()
        try await wait("owner ready") { owner.connection.model?.panes.isEmpty == false && owner.snapshot != nil }
        let client = try XCTUnwrap(owner.testClient)
        let initial = try client.model()
        let root = try XCTUnwrap(initial.panes.first?.id)
        let current = try XCTUnwrap(initial.layout.layout.openSessions.first)
        _ = try client.edit(.addWindow(.init(after: current.windows[0].id, new: .init(parent: root), session: current.id)))
        try await wait("cross-window child") { owner.connection.model?.panes.contains { $0.parent == root } == true }
        var model = try XCTUnwrap(owner.connection.model)
        let index = try XCTUnwrap(model.panes.firstIndex { $0.id == root })
        model.panes[index].inbox = true
        model.panes[index].status = .init(kind: .host(.init(pane: .program(.init()))), programStatus: .init(records: [.idle(.init(closeable: true, id: ""))], serial: 1), since: 0, title: "Editor")
        owner.connection.testReadyDirectory(model)
        owner.testReceive(try XCTUnwrap(Snapshot(model: model, marks: model.runtimeMarks)))
        let target = SessionMenuRow.Target(place: owner.connection.id, instance: ServerInstance(model.instance), session: current.id)
        var events: [String] = []
        owner.connection.testRootClose = { pane in
            XCTAssertEqual(pane, root)
            XCTAssertEqual(events, ["alert"])
            events.append("close")
            return .init(seq: 1, state: .queued)
        }
        owner.confirmClose(.pane(root), name: "Editor")
        XCTAssertNotNil(owner.preparedAlert)
        XCTAssertTrue(events.isEmpty)
        events.append("alert")
        owner.respondToAlert(.alertFirstButtonReturn)
        try await wait("close follows confirmation") { events == ["alert", "close"] }
        XCTAssertTrue(owner.connection.validates(target))
        let key = Connection.CloseKey(instance: target.instance, pane: root)
        try await wait("queued intent retained") { owner.connection.closeIntents[key] != nil }
        model.panes[index].status?.programStatus.records = []
        owner.connection.testReadyDirectory(model)
        owner.confirmClose(.pane(root), name: "Editor")
        XCTAssertEqual(owner.preparedAlert?.alert.messageText, "“Editor” has not answered")
        owner.respondToAlert(.alertSecondButtonReturn)
        XCTAssertNotNil(owner.connection.closeIntents[key])
        XCTAssertEqual(events, ["alert", "close"])
        model.panes[index].status?.programStatus.records = [.idle(.init(closeable: true, id: ""))]
        owner.connection.testReadyDirectory(model)
        owner.confirmClose(.pane(root), name: "Editor", force: true)
        XCTAssertEqual(owner.preparedAlert?.alert.messageText, "Force close “Editor”?")
        XCTAssertTrue(owner.preparedAlert?.alert.informativeText.contains("Its 1 child pane closes too.") == true)
        owner.respondToAlert(.alertSecondButtonReturn)
        XCTAssertNotNil(owner.connection.closeIntents[key])
        owner.confirmClose(.pane(root), name: "Editor")
        owner.respondToAlert(.alertFirstButtonReturn)
        XCTAssertNil(owner.preparedAlert)
        try await wait("forced target and cross-window child removed") { owner.connection.model?.panes.isEmpty == true }
        XCTAssertEqual(events, ["alert", "close"])
        XCTAssertNil(owner.connection.closeIntents[key])
    }

    func testRootWithoutInboxConfirmsOnceThenDeletes() async throws {
        let dir = try await koLaunched()
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: NSPasteboard(name: .init(UUID().uuidString))))
        let connection = Connection(host: .local)
        connection.testServerDir = dir
        let owner = privateOwner(host: .local, connection: connection, runtime: runtime, start: false)
        addTeardownBlock { @MainActor in owner.close(); connection.close() }
        owner.start()
        try await wait("owner ready") { connection.model?.panes.isEmpty == false && owner.snapshot != nil }
        var model = try XCTUnwrap(connection.model)
        let root = try XCTUnwrap(model.panes.first?.id)
        model.panes[0].inbox = false
        model.panes[0].status = .init(kind: .host(.init(pane: .program(.init()))),
            programStatus: .init(records: [.idle(.init(closeable: true, id: ""))], serial: 1), since: 0, title: "Editor")
        connection.testReadyDirectory(model)
        owner.testReceive(try XCTUnwrap(Snapshot(model: model, marks: model.runtimeMarks)))
        var messages = 0
        connection.testRootClose = { _ in
            messages += 1
            return .init(seq: 1, state: .queued)
        }
        owner.confirmClose(.pane(root), name: "Editor")
        XCTAssertNotNil(owner.preparedAlert)
        owner.respondToAlert(.alertFirstButtonReturn)
        XCTAssertNil(owner.preparedAlert)
        try await wait("one confirmation deletes the pane") { connection.model?.panes.isEmpty == true }
        XCTAssertEqual(messages, 0)
        XCTAssertTrue(connection.closeIntents.isEmpty)
    }

    func testPendingCloseIsNotResentAfterQueuedOrIO() throws {
        let connection = Connection(host: .local)
        let key = Connection.CloseKey(instance: ServerInstance("server"), pane: PaneID(number: 1))
        let first = try XCTUnwrap(connection.beginClose(key))
        XCTAssertTrue(connection.finishClose(key, id: first, state: .queued))
        XCTAssertNil(connection.beginClose(key))
        XCTAssertTrue(connection.finishClose(key, id: first, state: nil))
        XCTAssertNil(connection.beginClose(key))
    }

    func testLateAckCannotClearNewIntent() throws {
        let connection = Connection(host: .local)
        let key = Connection.CloseKey(instance: ServerInstance("server"), pane: PaneID(number: 1))
        let old = try XCTUnwrap(connection.beginClose(key))
        XCTAssertTrue(connection.finishClose(key, id: old, state: .acked))
        let current = try XCTUnwrap(connection.beginClose(key))
        XCTAssertFalse(connection.finishClose(key, id: old, state: .acked))
        XCTAssertEqual(connection.closeIntents[key]?.id, current)
    }

    func testWaitKeepsPendingIntent() throws {
        let connection = Connection(host: .local)
        let key = Connection.CloseKey(instance: ServerInstance("server"), pane: PaneID(number: 1))
        let intent = try XCTUnwrap(connection.beginClose(key))
        connection.finishClose(key, id: intent, state: .delivered)
        XCTAssertEqual(connection.closeIntents[key]?.id, intent)
        XCTAssertNil(connection.beginClose(key))
    }

    func testHoverSwapFixedInsetAndRowDoesNotActivate() throws {
        let window = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 400, height: 200), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.close() }
        let tabs = WindowTabs(frame: NSRect(x: 0, y: 120, width: 400, height: 36))
        window.contentView!.addSubview(tabs)
        tabs.entries = [.init(id: WindowID(number: 7), name: "Working", active: true, status: .waiting)]
        let label = tabs.labelRect(0)
        var selected = 0, closed: [WindowID] = []
        tabs.select = { _ in selected += 1 }
        tabs.close = { tab, _ in closed.append(tab.id) }
        tabs.mouseEntered(with: mouse(.mouseEntered, at: tabs.convert(NSPoint(x: label.maxX + 14, y: 18), to: nil), in: window))
        tabs.layoutSubtreeIfNeeded()
        XCTAssertFalse(tabs.closeButton.isHidden)
        XCTAssertEqual(tabs.closeButton.frame.size, NSSize(width: 16, height: 16))
        XCTAssertEqual(tabs.closeButton.frame.midX, label.maxX + 14)
        XCTAssertEqual(tabs.labelRect(0), label)
        XCTAssertEqual(label.minX, 27)
        try click(tabs.closeButton)
        XCTAssertEqual(closed, [WindowID(number: 7)])
        XCTAssertEqual(selected, 0)
        for point in [NSPoint(x: label.midX, y: 18), NSPoint(x: 60, y: 18), NSPoint(x: 17, y: 2)] {
            tabs.mouseMoved(with: mouse(.mouseMoved, at: tabs.convert(point, to: nil), in: window))
            tabs.layoutSubtreeIfNeeded()
            XCTAssertTrue(tabs.closeButton.isHidden)
        }
        tabs.mouseExited(with: mouse(.mouseExited, at: .zero, in: window))
        tabs.layoutSubtreeIfNeeded()
        XCTAssertTrue(tabs.closeButton.isHidden)
        XCTAssertEqual(tabs.labelRect(0), label)
        XCTAssertEqual(tabs.addWindow.frame.maxX, tabs.bounds.maxX)
        XCTAssertEqual(tabs.addWindow.frame.width, 28)

        let snapshot = fixtureSnapshot(window: 7, pane: 4, [("s", [.item(fixtureItem(4, window: 7, "agent", piLifecycle(.running(.init())),
                                                                                       records: [.working(.init(id: "child"))], mark: .running))])])
        let list = SidebarView(metrics: SidebarMetrics(try AppConfig.defaults().config.app.sidebar))
        list.frame = NSRect(x: 0, y: 0, width: 300, height: 110)
        window.contentView!.addSubview(list)
        list.showFixture(snapshot, expanded: snapshot.sidebarRowIDs)
        list.layoutSubtreeIfNeeded()
        let index = try XCTUnwrap(list.visualRows.firstIndex { $0.target != nil })
        let cell = try XCTUnwrap(list.visualTable.view(atColumn: 0, row: index, makeIfNecessary: true) as? SidebarCell)
        var paneCloses: [PaneID] = [], activations = 0
        list.closePane = { _, row, _ in if let pane = row.target?.pane { paneCloses.append(pane) } }
        list.activateDestination = { _, _ in activations += 1 }
        cell.layoutSubtreeIfNeeded()
        cell.updateTrackingAreas()
        let firstDot = NSPoint(x: cell.visualMarkCenter.x - 6, y: cell.visualMarkCenter.y)
        XCTAssertFalse(cell.close.frame.contains(firstDot))
        XCTAssertTrue(try XCTUnwrap(cell.trackingAreas.first).rect.contains(firstDot))
        for point in [NSPoint(x: 60, y: cell.close.frame.midY), NSPoint(x: 20, y: cell.bounds.maxY - 1)] {
            cell.mouseEntered(with: mouse(.mouseEntered, at: cell.convert(point, to: nil), in: window))
            XCTAssertTrue(cell.close.isHidden)
        }
        cell.mouseEntered(with: mouse(.mouseEntered, at: cell.convert(firstDot, to: nil), in: window))
        cell.layoutSubtreeIfNeeded()
        XCTAssertFalse(cell.close.isHidden)
        XCTAssertEqual(cell.close.frame.size, NSSize(width: 12, height: 12))
        XCTAssertEqual(cell.close.frame.maxX, cell.bounds.maxX - 8)
        let bitmap = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 24, pixelsHigh: 24, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
        let graphics = try XCTUnwrap(NSGraphicsContext(bitmapImageRep: bitmap))
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = graphics
        graphics.cgContext.scaleBy(x: 2, y: 2)
        cell.close.draw(cell.close.bounds)
        NSGraphicsContext.restoreGraphicsState()
        XCTAssertEqual(bitmap.colorAt(x: 0, y: 0)?.alphaComponent, 0)
        var rightmost: Int?
        for x in 0..<bitmap.pixelsWide {
            for y in 0..<bitmap.pixelsHigh where (bitmap.colorAt(x: x, y: y)?.alphaComponent ?? 0) > 0.1 { rightmost = x; break }
        }
        let inkRight = cell.close.frame.minX + CGFloat(try XCTUnwrap(rightmost) + 1) * cell.close.bounds.width / CGFloat(bitmap.pixelsWide)
        XCTAssertEqual(inkRight, cell.bounds.maxX - 8, accuracy: 1)
        try click(cell.close)
        XCTAssertEqual(paneCloses, [PaneID(number: 4)])
        XCTAssertEqual(activations, 0)
        cell.mouseExited(with: mouse(.mouseExited, at: .zero, in: window))
        XCTAssertTrue(cell.close.isHidden)
        let record = try XCTUnwrap(list.visualRows.firstIndex { if case .program = $0.id { true } else { false } })
        let recordCell = try XCTUnwrap(list.visualTable.view(atColumn: 0, row: record, makeIfNecessary: true) as? SidebarCell)
        recordCell.layoutSubtreeIfNeeded()
        recordCell.mouseEntered(with: mouse(.mouseEntered, at: recordCell.convert(NSPoint(x: recordCell.close.frame.midX, y: recordCell.close.frame.midY), to: nil), in: window))
        XCTAssertTrue(recordCell.close.isHidden)
    }

    func testKillTargetsConfirmationCmdWAndNewWindowFocus() async throws {
        let dir = try await koLaunched()
        let board = NSPasteboard(name: .init("kux-" + UUID().uuidString))
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        owner.connection.testServerDir = dir
        addTeardownBlock { @MainActor in owner.close(); board.releaseGlobally() }
        owner.start()
        try await wait("private owner ready") { owner.testClient != nil && owner.snapshot != nil && owner.testSession?.windows.values.first?.displayedPanes.first != nil }
        let original = try XCTUnwrap(owner.stressState.0.window)
        owner.window.display()
        try click(owner.sidebar.visualNewWindow)
        try await wait("plus creates and selects another window") { owner.stressState.0.windows.count == 2 && owner.stressState.0.window != original }
        let created = try XCTUnwrap(owner.stressState.0.window)
        let pane = try XCTUnwrap(owner.testSession?.windows[created]?.displayedPanes.first)
        try await wait("new window receives terminal focus") { owner.window.firstResponder === pane }
        func status(_ running: Bool, pane: PaneView, created: WindowID) async throws {
            try await wait("the snapshot has the pane") { SidebarFeed.sidebarRows(owner.snapshot, scope: owner.sidebarScope, expanded: []).contains { $0.target?.pane == pane.pane } }
            let phase: KoSchema.Phase = running ? .running(.init(fullscreen: false, origin: .command(.init(command: "sleep 60", startedAt: fixtureSince)))) : .idle(.init())
            let snapshot = withLifecycle(try XCTUnwrap(owner.snapshot), pane: pane.pane,
                .live(.host(.init(pane: .terminal(KoSchema.Shell(phase: phase, report: nil))))), mark: running ? .running : .none_)
            owner.testReceive(snapshot)
        }
        try await status(true, pane: pane, created: created)
        let tabs = owner.sidebar.tabs
        owner.sidebar.isCollapsed = true
        owner.window.contentView?.superview?.layoutSubtreeIfNeeded()
        let tabIndex = try XCTUnwrap(tabs.entries.firstIndex { $0.id == created })
        let tabPoint = tabs.convert(NSPoint(x: tabs.labelRect(tabIndex).maxX + 14, y: 18), to: nil)
        tabs.mouseEntered(with: mouse(.mouseEntered, at: tabPoint, in: owner.window))
        tabs.layoutSubtreeIfNeeded()
        try click(tabs.closeButton)
        XCTAssertEqual(owner.preparedAlert?.alert.informativeText, "A program is still running in this window. Closing the window will end it.")
        owner.respondToAlert(.alertSecondButtonReturn)
        try await wait("window confirmation dismissed") { owner.window.attachedSheet == nil }
        try await status(true, pane: pane, created: created)
        owner.sidebar.isCollapsed = false
        owner.window.contentView?.superview?.layoutSubtreeIfNeeded()
        let list = owner.sidebar.list
        let row = try XCTUnwrap(list.visualRows.firstIndex { $0.target?.pane == pane.pane })
        let cell = try XCTUnwrap(list.visualTable.view(atColumn: 0, row: row, makeIfNecessary: true) as? SidebarCell)
        cell.layoutSubtreeIfNeeded()
        cell.mouseEntered(with: mouse(.mouseEntered, at: cell.convert(NSPoint(x: cell.close.frame.midX, y: cell.close.frame.midY), to: nil), in: owner.window))
        cell.layoutSubtreeIfNeeded()
        try click(cell.close)
        XCTAssertEqual(owner.preparedAlert?.alert.informativeText, "A program is still running in this pane. Closing the pane will end it.")
        owner.respondToAlert(.alertSecondButtonReturn)
        try await wait("pane confirmation dismissed") { owner.window.attachedSheet == nil }
        try await status(true, pane: pane, created: created)
        owner.window.makeFirstResponder(pane)
        // A hidden owner cannot be NSApp's main window: its global Close menu
        // would consume Cmd-W without a target. Exercise Ghostty's pane binding.
        let menu = NSApp.mainMenu
        NSApp.mainMenu = nil
        defer { NSApp.mainMenu = menu }
        let cmdW = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .command, timestamp: 0,
            windowNumber: owner.window.windowNumber, context: nil, characters: "w", charactersIgnoringModifiers: "w", isARepeat: false, keyCode: 13)!
        XCTAssertTrue(pane.performKeyEquivalent(with: cmdW))
        try await drain(runtime)
        XCTAssertEqual(owner.preparedAlert?.alert.messageText, "Close “sleep 60”?")
        XCTAssertNotNil(owner.testSession?.windows[created])
        owner.respondToAlert(.alertSecondButtonReturn)
        XCTAssertNil(owner.preparedAlert)
        try await wait("Cmd-W confirmation dismissed") { owner.window.attachedSheet == nil }
        try await status(false, pane: pane, created: created)
        XCTAssertTrue(pane.performKeyEquivalent(with: cmdW))
        try await drain(runtime)
        XCTAssertNil(owner.preparedAlert)
        try await wait("quiet Cmd-W kills originating pane, not original window") { owner.stressState.0.windows.count == 1 }
        XCTAssertEqual(owner.stressState.0.window, original)
        owner.sidebar.visualNewWindow.performClick(nil)
        try await wait("another close target created") { owner.stressState.0.windows.count == 2 && owner.stressState.0.window != original && owner.stressState.0.window.flatMap { owner.testSession?.windows[$0]?.displayedPanes.first } != nil }
        let tab = try XCTUnwrap(owner.sidebar.tabs.entries.first { $0.id != original })
        let nextPane = try XCTUnwrap(owner.testSession?.windows[tab.id]?.displayedPanes.first)
        try await status(false, pane: nextPane, created: tab.id)
        owner.sidebar.isCollapsed = true
        owner.window.contentView?.superview?.layoutSubtreeIfNeeded()
        let nextIndex = try XCTUnwrap(tabs.entries.firstIndex { $0.id == tab.id })
        tabs.mouseEntered(with: mouse(.mouseEntered, at: tabs.convert(NSPoint(x: tabs.labelRect(nextIndex).maxX + 14, y: 18), to: nil), in: owner.window))
        tabs.layoutSubtreeIfNeeded()
        try click(tabs.closeButton)
        try await wait("quiet window close kills right target") { owner.stressState.0.windows.count == 1 }
        XCTAssertEqual(owner.stressState.0.windows.first?.id, original)
        owner.sidebar.isCollapsed = false
        owner.window.contentView?.superview?.layoutSubtreeIfNeeded()
        owner.sidebar.visualNewWindow.performClick(nil)
        try await wait("quiet row target created") { owner.stressState.0.windows.count == 2 && owner.stressState.0.window != original && owner.stressState.0.window.flatMap { owner.testSession?.windows[$0]?.displayedPanes.first } != nil }
        let rowWindow = try XCTUnwrap(owner.stressState.0.window)
        let rowPane = try XCTUnwrap(owner.testSession?.windows[rowWindow]?.displayedPanes.first)
        try await status(false, pane: rowPane, created: rowWindow)
        let quietRow = try XCTUnwrap(list.visualRows.firstIndex { $0.target?.pane == rowPane.pane })
        let quietCell = try XCTUnwrap(list.visualTable.view(atColumn: 0, row: quietRow, makeIfNecessary: true) as? SidebarCell)
        quietCell.layoutSubtreeIfNeeded()
        quietCell.mouseEntered(with: mouse(.mouseEntered, at: quietCell.convert(NSPoint(x: quietCell.close.frame.midX, y: quietCell.close.frame.midY), to: nil), in: owner.window))
        quietCell.layoutSubtreeIfNeeded()
        try click(quietCell.close)
        XCTAssertNil(owner.preparedAlert)
        try await wait("quiet row close kills right pane") { owner.stressState.0.windows.count == 1 }
        XCTAssertEqual(owner.stressState.0.windows.first?.id, original)
        owner.sidebar.visualNewWindow.performClick(nil)
        try await wait("confirmed window target created") { owner.stressState.0.windows.count == 2 && owner.stressState.0.window != original && owner.stressState.0.window.flatMap { owner.testSession?.windows[$0]?.displayedPanes.first } != nil }
        let confirmedWindow = try XCTUnwrap(owner.stressState.0.window)
        let confirmedPane = try XCTUnwrap(owner.testSession?.windows[confirmedWindow]?.displayedPanes.first)
        try await status(true, pane: confirmedPane, created: confirmedWindow)
        owner.sidebar.isCollapsed = true
        owner.window.contentView?.superview?.layoutSubtreeIfNeeded()
        let confirmedIndex = try XCTUnwrap(tabs.entries.firstIndex { $0.id == confirmedWindow })
        tabs.mouseEntered(with: mouse(.mouseEntered, at: tabs.convert(NSPoint(x: tabs.labelRect(confirmedIndex).maxX + 14, y: 18), to: nil), in: owner.window))
        tabs.layoutSubtreeIfNeeded()
        try click(tabs.closeButton)
        XCTAssertNotNil(owner.preparedAlert)
        owner.respondToAlert(.alertFirstButtonReturn)
        try await wait("confirmed window close kills right target") { owner.stressState.0.windows.count == 1 }
        XCTAssertEqual(owner.stressState.0.windows.first?.id, original)
        XCTAssertNil(owner.preparedAlert)
    }


}
