import AppKit
import KoClient
import KoClientKit
import KoModel
import SidebarFeed
import XCTest
@testable import Kido

@MainActor final class ConnectionSwitchTests: KoTestCase {
    private func selectionBarrier(_ owner: WindowOwner) throws {
        let client = try XCTUnwrap(owner.testClient)
        let pane = try XCTUnwrap(client.model().selection.pane)
        let request = try client.select(KO_SELECT_PANE, pane)
        wait("selection barrier") { owner.testSelectedRequest == request }
    }

    func testPaletteUsesTheOtherWindowAndRejectsActionsAfterAPlaceSwitch() throws {
        let dir = try serverWithWindows([2])
        let board = NSPasteboard(name: .init("palette-place-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        let anchor = try XCTUnwrap(app.open(.local, start: false))
        anchor.connection.testEndpoint = .unix(dir + "/socket")
        anchor.begin(.launch)
        wait("anchor attaches") { anchor.testClient != nil && anchor.snapshot != nil }
        let client = try XCTUnwrap(anchor.testClient)
        _ = try client.edit(try client.model().newSession("other"))
        wait("second palette session") { anchor.connection.model?.layout.layout.openSessions.count == 2 }
        let other = try XCTUnwrap(app.open(.local, initialTarget: .init(instance: try XCTUnwrap(anchor.snapshot).serverInstance, session: SessionID(number: 2))))
        defer { app.owners.forEach { $0.close() } }
        wait("both palette windows") { anchor.testBanner.isHidden && other.testBanner.isHidden }
        let snapshot = try XCTUnwrap(anchor.snapshot)
        let original = snapshot.client.pane
        let pane = try XCTUnwrap(anchor.projection.placements.values.first { $0.session == SessionID(number: 2) }?.pane)
        let position = try XCTUnwrap(anchor.projection.placements[pane])
        other.perform(.jump(position))
        wait("other window shows the palette target") { other.testNavigationIdle && other.snapshot?.client.pane == pane }
        let row = try XCTUnwrap(PaletteEntry.panes(anchor).first { $0.id == .pane(position) })
        guard case .run(let activate) = row.operation else { return XCTFail("pane row must have an action") }
        activate()
        try selectionBarrier(anchor)
        try selectionBarrier(other)
        XCTAssertEqual(try anchor.testClient?.model().selection.pane, original)
        XCTAssertEqual(try other.testClient?.model().selection.pane, pane)
        let connection = Connection(host: .remote("same-server-other-place"))
        connection.testEndpoint = .unix(dir + "/socket")
        connection.start()
        defer { connection.close() }
        wait("other place directory") { connection.model != nil }
        anchor.switchConnection(connection, intent: .session(.init(instance: snapshot.serverInstance, session: snapshot.client.session)))
        wait("anchor attaches to another place with the same server instance") { anchor.testBanner.isHidden && anchor.connection === connection }
        XCTAssertNotNil(row.check())
        try selectionBarrier(anchor)
        let before = anchor.testSelectedEvents
        activate()
        try selectionBarrier(anchor)
        XCTAssertEqual(anchor.testSelectedEvents, before + 1)
    }

    func testSessionReturnRestoresPositionOnSamePlace() throws {
        try checkSessionReturn(restoration: .samePlace)
    }

    func testSessionReturnRestoresPositionAcrossPlaces() throws {
        try checkSessionReturn(restoration: .crossPlace)
    }

    func testSessionReturnRestoresPositionAfterReconnect() throws {
        try checkSessionReturn(restoration: .reconnect)
    }

    func testSessionReturnRestoresFloatingPaneWindow() throws {
        try checkSessionReturn(restoration: .floatingPane)
    }

    private enum Restoration { case samePlace, crossPlace, reconnect, floatingPane }

    private func checkSessionReturn(restoration: Restoration) throws {
        let local: String
        if restoration == .floatingPane {
            local = try server()
            let pane = #"{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}"#
            try put(#"{"revision":0,"layout":{"sessions":[{"name":"s","windows":[{"name":"w","tree":{"pane":\#(pane)}}],"floats":[{"pane":\#(pane),"x":2,"y":2,"cols":30,"rows":8}]}]}}"#, dir: local)
        } else { local = try serverWithWindows([1, 2]) }
        let remote = try serverWithWindows([1])
        let board = NSPasteboard(name: .init("session-return-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(($0.host == .local ? local : remote) + "/socket") }
        let owner = try XCTUnwrap(app.open(.local))
        defer { app.owners.forEach { $0.close() }; app.connections.forEach { $0.close() } }
        wait("initial session attaches") { owner.snapshot != nil && owner.testBanner.isHidden }
        let origin = owner.connection
        let initial = try XCTUnwrap(owner.snapshot)
        let client = try XCTUnwrap(owner.testClient)
        let model = try client.model()
        let session = try XCTUnwrap(model.layout.layout.openSessions.first)
        let window = try XCTUnwrap(session.windows.last)
        let pane = try XCTUnwrap(restoration == .floatingPane ? client.model().layout.layout.openSessions.first?.floats.last?.pane : window.panes.last)
        let position = try XCTUnwrap(owner.projection.placements[pane])
        owner.perform(.jump(position))
        wait("window two and its last pane selected") { owner.testNavigationIdle && owner.snapshot?.client == position }
        let returnTarget = SessionMenuRow.Target(place: origin.id, instance: initial.serverInstance, session: session.id)
        if restoration == .crossPlace {
            app.connectMenuHost(.remote("session-return"), in: owner)
            wait("other place directory ready") { app.connections.count == 2 && app.connections.last?.model != nil }
            let connection = try XCTUnwrap(app.connections.last)
            let other = try XCTUnwrap(connection.model)
            let target = SessionMenuRow.Target(place: connection.id, instance: ServerInstance(other.instance), session: try XCTUnwrap(other.layout.layout.openSessions.first?.id))
            app.activateSession(.init(target: target, selection: .session), in: owner)
            wait("other place attaches") { owner.connection === connection && owner.snapshot != nil && owner.testBanner.isHidden }
        } else {
            let edited = try client.edit(try client.model().newSession("other"))
            guard case .session(let created)? = edited.target else { return XCTFail("Expected a new session") }
            wait("other session is listed") { origin.model?.layout.layout.session(created.session) != nil }
            let target = SessionMenuRow.Target(place: origin.id, instance: initial.serverInstance, session: created.session)
            app.activateSession(.init(target: target, selection: .session), in: owner)
            wait("other session selected") { owner.snapshot?.client.session == created.session && owner.testNavigationIdle }
            if restoration == .reconnect {
                let oldClient = owner.testClient
                origin.start()
                wait("same instance reconnects") { owner.testClient != nil && owner.testClient !== oldClient && owner.testBanner.isHidden && owner.snapshot?.serverInstance == initial.serverInstance }
            }
        }
        app.activateSession(.init(target: returnTarget, selection: .session), in: owner)
        wait("original session returns") { owner.connection === origin && owner.snapshot?.client.session == session.id && owner.testNavigationIdle && owner.testBanner.isHidden }
        try selectionBarrier(owner)
        XCTAssertEqual(owner.shownWindow, position.window, "Session return must display the restored pane's window")
        XCTAssertEqual(owner.navigation.session, position.session, "Session return must display the restored pane's session")
        XCTAssertEqual(owner.snapshot?.client.window, position.window, "Session return must restore this native window's selected tab")
        XCTAssertEqual(owner.snapshot?.client.pane, position.pane, "Session return must restore this native window's selected pane")
    }

    private var contextMenuTimers: [Timer] = []
    @objc private func contextMenuBegan(_ notification: Notification) {
        guard let menu = notification.object as? NSMenu else { return }
        contextMenuTimers = [0.0, 1.0].map { Timer(timeInterval: $0, target: menu, selector: #selector(NSMenu.cancelTracking), userInfo: nil, repeats: false) }
        for timer in contextMenuTimers { RunLoop.main.add(timer, forMode: .common) }
    }

    func testStaleSessionActionsDoNotMutateReplacementInstance() throws {
        let local = try serverWithWindows([1]), remote = try serverWithWindows([1])
        let board = NSPasteboard(name: .init("stale-session-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(($0.host == .local ? local : remote) + "/socket") }
        let owner = try XCTUnwrap(app.open(.local))
        defer { app.closePalette(.moved); owner.close(); app.connections.forEach { $0.close() } }
        wait("anchor ready") { owner.snapshot != nil }
        app.connectMenuHost(.remote("stale-actions"), in: owner)
        wait("target directory ready") { app.connections.last?.model != nil && app.connections.count == 2 }
        let connection = try XCTUnwrap(app.connections.last), model = try XCTUnwrap(connection.model)
        let target = SessionMenuRow.Target(place: connection.id, instance: ServerInstance(model.instance), session: try XCTUnwrap(model.layout.layout.openSessions.first?.id))
        app.sessionContextMenu(target, in: owner).performActionForItem(at: 0)
        let palette = try XCTUnwrap(app.palettePanel?.palette)
        app.sessionContextMenu(target, in: owner).performActionForItem(at: 1)
        XCTAssertNotNil(owner.preparedAlert)
        try run(["kill-server"], dir: remote)
        wait("target disconnects") { connection.sessionPresentation != .ready }
        _ = try serverWithWindows([1], at: remote)
        connection.reconnect()
        wait("replacement directory ready") { connection.sessionPresentation == .ready && connection.model?.instance != model.instance }
        palette.sessionName("stale rename")
        XCTAssertEqual(palette.error, "That session is gone")
        owner.respondToAlert(.alertFirstButtonReturn)
        mainQueueDrained()
        let fresh = try XCTUnwrap(connection.model)
        let replacement = SessionMenuRow.Target(place: connection.id, instance: ServerInstance(fresh.instance), session: try XCTUnwrap(fresh.layout.layout.openSessions.first?.id))
        var result: Result<KoSchema.Edited, Error>?
        connection.editSession(replacement, .renameSession(.init(name: "replacement", session: replacement.session))) { result = $0 }
        wait("replacement accepts a fresh edit") { result != nil }
        if case .failure(let error) = result { XCTFail("Fresh edit failed: \(error)") }
        wait("replacement survives stale actions") { connection.model?.layout.layout.openSessions.first?.name == "replacement" }
        XCTAssertTrue(owner.connection.host == .local)
    }

    func testDirectoryRenameAfterSameInstanceReconnect() throws {
        let dir = try serverWithWindows([1])
        let connection = Connection(host: .remote("reconnect-test"))
        connection.testEndpoint = .unix(dir + "/socket")
        connection.start()
        defer { connection.close() }
        wait("initial directory") { connection.model != nil && connection.sessionPresentation == .ready }
        let model = try XCTUnwrap(connection.model)
        let target = SessionMenuRow.Target(place: connection.id, instance: ServerInstance(model.instance), session: try XCTUnwrap(model.layout.layout.openSessions.first?.id))
        connection.reconnect()
        wait("same instance reconnects") { connection.sessionPresentation == .ready }
        var result: Result<KoSchema.Edited, Error>?
        connection.editSession(target, .renameSession(.init(name: "renamed", session: target.session))) { result = $0 }
        wait("rename answers") { result != nil }
        if case .failure(let error) = result { XCTFail("Directory rename failed: \(error)") }
        wait("directory rename is published") { connection.model?.layout.layout.openSessions.first?.name == "renamed" }
    }

    func testNewSessionCancelsADeferredHeaderWindow() throws {
        let dir = try serverWithWindows([1])
        let board = NSPasteboard(name: .init("deferred-window-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(dir + "/socket") }
        let owner = try XCTUnwrap(app.open(.local))
        defer { owner.close() }
        wait("owner ready for deferred action") { owner.snapshot != nil && owner.testBanner.isHidden }
        let snapshot = try XCTUnwrap(owner.snapshot), client = try XCTUnwrap(owner.testClient)
        let target = SessionMenuRow.Target(place: owner.connection.id, instance: snapshot.serverInstance, session: snapshot.client.session)
        let gate = DispatchSemaphore(value: 0)
        let entered = expectation(description: "new session edit is held")
        owner.testEditor { edit in
            if case .addSession(let session) = edit, session.name == "replacement" {
                entered.fulfill()
                XCTAssertEqual(gate.wait(timeout: .now() + 5), .success)
            }
            return try client.edit(edit)
        }
        app.sessionAction(target, .newWindow, in: owner)
        owner.createSession("replacement")
        wait(for: [entered], timeout: 5)
        try selectionBarrier(owner)
        gate.signal()
        wait("all user edits settle") { !owner.testEditing && owner.connection.model?.layout.layout.openSessions.count == 2 }
        try selectionBarrier(owner)
        XCTAssertEqual(try client.model().layout.layout.session(target.session)?.windows.count, 1)
    }

    func testGroupedModeHidesAndRestoresToolbarControls() throws {
        let dir = try serverWithWindows([1])
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(dir + "/socket") }
        let owner = try XCTUnwrap(app.open(.local))
        defer { app.closeSessionMenu(.moved); owner.close() }
        wait("toolbar attached") { owner.snapshot != nil && owner.testBanner.isHidden }
        let sidebar = owner.sidebar
        sidebar.isCollapsed = false
        let root = try XCTUnwrap(owner.window.contentView?.superview)
        root.layoutSubtreeIfNeeded()
        let metrics = sidebar.list.metrics
        app.showSessionMenu(in: owner)
        XCTAssertNotNil(app.sessionMenuPanel)
        sidebar.list.chooseFilter(.location)
        wait("grouped mode") { sidebar.filter == .location && sidebar.list.visualEntries.contains(.newSession(owner.connection.id)) }
        root.layoutSubtreeIfNeeded()
        sidebar.viewDidLayout()
        XCTAssertEqual(sidebar.list.metrics, metrics)
        XCTAssertTrue(sidebar.sessionTitle.isHiddenOrHasHiddenAncestor)
        XCTAssertNil(app.sessionMenuPanel)
        XCTAssertTrue(sidebar.visualNewWindow.isHidden)
        let local = try XCTUnwrap(sidebar.list.visualEntries.first { if case .newSession = $0 { true } else { false } })
        XCTAssertEqual(local, .newSession(owner.connection.id))
        var windows = 0
        sidebar.tabs.addWindow.invoke = { windows += 1 }
        sidebar.isCollapsed = true
        root.layoutSubtreeIfNeeded()
        XCTAssertFalse(sidebar.sessionTitle.isHiddenOrHasHiddenAncestor)
        sidebar.focusSidebar(nil)
        root.layoutSubtreeIfNeeded()
        XCTAssertTrue(sidebar.isFloating)
        XCTAssertFalse(sidebar.sessionTitle.isHiddenOrHasHiddenAncestor)
        sidebar.dismissFloating()
        sidebar.isCollapsed = false
        sidebar.list.chooseFilter(.session)
        XCTAssertEqual(sidebar.filter, .session)
        root.layoutSubtreeIfNeeded()
        sidebar.viewDidLayout()
        XCTAssertEqual(sidebar.list.metrics, metrics)
        XCTAssertFalse(sidebar.sessionTitle.isHiddenOrHasHiddenAncestor)
        XCTAssertEqual(sidebar.visualNewWindow.toolTip, "New Window")
        sidebar.visualNewWindow.invoke()
        XCTAssertEqual(windows, 1)
    }

    func testTitleContextMenuCapturesSessionAndDoesNotRunPrimaryClick() throws {
        let dir = try serverWithWindows([1])
        let board = NSPasteboard(name: .init("title-context-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(dir + "/socket") }
        let owner = try XCTUnwrap(app.open(.local))
        defer { app.closePalette(.moved); app.closeSessionMenu(.moved); owner.close() }
        wait("title session") { owner.snapshot != nil && owner.testBanner.isHidden }
        let original = try XCTUnwrap(owner.snapshot)
        let host = try XCTUnwrap(owner.sidebar.sessionTitle.superview)
        func event(_ type: NSEvent.EventType, _ flags: NSEvent.ModifierFlags = []) throws -> NSEvent {
            try XCTUnwrap(NSEvent.mouseEvent(with: type, location: host.convert(NSPoint(x: 10, y: 10), to: nil), modifierFlags: flags, timestamp: 0, windowNumber: owner.window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        }
        let down = try event(.leftMouseDown), up = try event(.leftMouseUp), right = try event(.rightMouseDown)
        host.mouseDown(with: down)
        let captured = try XCTUnwrap(host.menu(for: right))
        host.mouseUp(with: up)
        XCTAssertNil(app.sessionMenuPanel)
        XCTAssertEqual(captured.items.map(\.title), ["Rename Session…", "Close Session"])
        host.mouseDown(with: down); host.mouseUp(with: up)
        XCTAssertNotNil(app.sessionMenuPanel)
        _ = host.menu(for: right)
        XCTAssertNil(app.sessionMenuPanel)
        NotificationCenter.default.addObserver(self, selector: #selector(contextMenuBegan(_:)), name: NSMenu.didBeginTrackingNotification, object: nil)
        defer {
            NotificationCenter.default.removeObserver(self, name: NSMenu.didBeginTrackingNotification, object: nil)
            contextMenuTimers.forEach { $0.invalidate() }
        }
        host.mouseDown(with: try event(.leftMouseDown, .control))
        host.mouseUp(with: try event(.leftMouseUp, .control))
        XCTAssertNil(app.sessionMenuPanel)
        let client = try XCTUnwrap(owner.testClient)
        let edited = try client.edit(try client.model().newSession("another"))
        guard case .session(let created)? = edited.target else { return XCTFail("Expected new session") }
        wait("second session admitted") { owner.connection.model?.layout.layout.session(created.session) != nil }
        owner.perform(.selectSession(created.session))
        wait("owner moves after the context menu opened") { owner.snapshot?.client.session == created.session }
        captured.performActionForItem(at: 0)
        guard case .sessionName(.rename(let target, _)) = app.palettePanel?.palette.mode else { return XCTFail("Expected captured rename") }
        XCTAssertEqual(target.session, original.client.session)
        XCTAssertEqual(target.instance, original.serverInstance)
    }

    private func report(_ state: String, pane: PaneID, on dir: String) throws {
        let input = dir + "/status.json"
        try #"{"type":"set","id":"build","state":"\#(state)"}"#.write(toFile: input, atomically: true, encoding: .utf8)
        try run(["api", "--input", input, "/panes/\(pane)/status"], dir: dir)
    }

    func testGroupedSidebarKeepsSeenOutcomesAcrossSessionSwitches() throws {
        let dir = try server()
        let pane = #"{"pane":{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}}"#
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"a","windows":[{"name":"one","tree":\#(pane)}]},{"name":"b","windows":[{"name":"two","tree":\#(pane)}]},{"name":"c","windows":[{"name":"three","tree":\#(pane)}]}]}}"#, dir: dir)
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(dir + "/socket") }
        let owner = try XCTUnwrap(app.open(.local))
        defer { app.owners.forEach { $0.close() }; app.connections.forEach { $0.close() } }
        owner.testAttended = false
        let list = owner.sidebar.list
        list.chooseFilter(.all)
        wait("first session selected") { owner.testBanner.isHidden && list.visualRows.count == 3 && list.visualTarget?.session == SessionID(number: 1) }
        let snapshot = try XCTUnwrap(owner.snapshot)
        let a = try XCTUnwrap(list.visualTarget)
        let b = SessionMenuRow.Target(place: a.place, instance: a.instance, session: snapshot.sessions[1].id)
        let other = try XCTUnwrap(app.open(.local, initialTarget: .init(instance: a.instance, session: snapshot.sessions[2].id)))
        let id = snapshot.client.pane
        func rows(_ window: WindowOwner) -> [SidebarRow] {
            window.sidebar.list.visualRows.filter { $0.id.session == a.session }
        }
        func select(_ target: SessionMenuRow.Target) {
            app.activateSession(.init(target: target, selection: .session), in: owner)
            wait("session selected") { owner.testNavigationIdle && owner.snapshot?.client.session == target.session && list.visualTarget == target }
        }
        wait("third session selected in the other window") { other.testBanner.isHidden && other.sidebar.list.visualTarget?.session == snapshot.sessions[2].id }
        try report("error", pane: id, on: dir)
        wait("unseen failure in both windows") {
            rows(owner).first?.status == .error && rows(other).first?.status == .error && owner.connection.model?.pane(id)?.mark == .failed
        }
        list.setExpanded(a, .pane(a.session, id), true)
        XCTAssertEqual(rows(owner).map(\.status), [.error, .error])
        owner.testAttended = true
        wait("the pane and its record are seen") { rows(owner).map(\.status) == [.quiet, .quiet] }
        XCTAssertEqual(owner.connection.model?.pane(id)?.mark, .failed)
        select(b)
        XCTAssertEqual(rows(owner).map(\.status), [.quiet, .quiet])
        XCTAssertFalse(rows(owner).contains { $0.focused || $0.grouped })
        list.toggleSession(a)
        guard case .session(let header)? = list.visualEntries.first else { return XCTFail("Expected the first session header") }
        XCTAssertEqual(header.disclosure, .folded([.init(status: .quiet)]))
        list.toggleSession(a)
        select(a)
        XCTAssertEqual(rows(owner).map(\.status), [.quiet, .quiet])
        list.chooseFilter(.location)
        select(b)
        try report("done", pane: id, on: dir)
        wait("new success while away") { rows(owner).map(\.status) == [.done, .done] && owner.connection.model?.pane(id)?.mark == .done }
        select(a)
        wait("success seen") { rows(owner).map(\.status) == [.quiet, .quiet] }
        select(b)
        XCTAssertEqual(rows(owner).map(\.status), [.quiet, .quiet])
        try report("error", pane: id, on: dir)
        wait("new failure while away") {
            rows(owner).map(\.status) == [.error, .error] && rows(other).first?.status == .error && owner.connection.model?.pane(id)?.mark == .failed
        }
        select(a)
        wait("new failure seen in both windows") { rows(owner).map(\.status) == [.quiet, .quiet] && rows(other).first?.status == .quiet }
        select(b)
        XCTAssertEqual(rows(owner).map(\.status), [.quiet, .quiet])

        let selectedRow = try XCTUnwrap(list.visualRows.first { $0.id.session == b.session })
        owner.testReceive(.failed(code: KO_ERR_SILENT, message: "window link lost"))
        mainQueueDrained()
        XCTAssertEqual(rows(owner).map(\.status), [.error, .error])
        var directory = try XCTUnwrap(owner.connection.model)
        for index in directory.panes.indices { directory.panes[index].label = "Directory update" }
        owner.connection.testDirectoryModel = directory
        mainQueueDrained()
        XCTAssertEqual(rows(owner).first?.title, "Directory update")
        XCTAssertEqual(list.visualRows.first { $0.id.session == b.session }?.title, selectedRow.title)
    }

    func testConfirmedBusyPaneCloseInAnotherSidebarSession() throws {
        let dir = try server()
        let pane = #"{"pane":{"new":{"command":{"type":"shell","command":"printf '\\033]133;C\\007'; exec /bin/sleep 60"}}}}"#
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"first","windows":[{"name":"one","tree":\#(pane)}]},{"name":"second","windows":[{"name":"two","tree":\#(pane)}]}]}}"#, dir: dir)
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(dir + "/socket") }
        let owner = try XCTUnwrap(app.open(.local))
        defer { owner.close() }
        owner.sidebar.list.chooseFilter(.all)
        wait("both sidebar sessions") { owner.snapshot != nil && owner.sidebar.list.visualRows.count == 2 }
        let original = try XCTUnwrap(owner.snapshot?.client.session)
        let entry = try XCTUnwrap(owner.sidebar.list.visualEntries.first {
            if case .pane(let target, _) = $0 { target.session != original } else { false }
        })
        guard case .pane(let target, let row) = entry else { return XCTFail("Expected other session pane") }
        let id = try XCTUnwrap(row.target?.pane)
        wait("the other busy pane") { owner.testModel?.pane(id)?.mark == .running }
        owner.window.setFrameOrigin(NSPoint(x: -10000, y: -10000))
        owner.window.orderFront(nil)
        owner.sidebar.list.closePane(target, row, false)
        let pending = try XCTUnwrap(owner.preparedAlert)
        wait("the other session close sheet") { pending.host.attachedSheet === pending.alert.window }
        pending.host.endSheet(pending.alert.window, returnCode: .alertFirstButtonReturn)
        wait("the other session pane is deleted") { owner.testModel?.pane(id) == nil }
        XCTAssertEqual(owner.snapshot?.client.session, original)
    }

    func testRecentLocationsRenderWithoutConnecting() throws {
        let dir = try serverWithWindows([1])
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(dir + "/socket") }
        let owner = try XCTUnwrap(app.open(.local))
        defer { app.owners.forEach { $0.close() } }
        owner.sidebar.list.chooseFilter(.all)
        wait("local directory") { owner.snapshot != nil && owner.sidebar.list.visualEntries.count == 3 && owner.sidebar.list.visualEntries.last == .newSession(owner.connection.id) }
        app.routes.remember(.remote("recent-only"))
        mainQueueDrained()
        XCTAssertEqual(app.connections.count, 1)
        XCTAssertEqual(owner.sidebar.list.visualEntries.count, 4, "A recent location appears without a directory connection")
        app.routes.remember(.remote("second-recent"))
        mainQueueDrained()
        let order = app.routes.recent.entries.map(\.host)
        let host = try XCTUnwrap(order.last)
        let original = owner.connection
        app.locationAction(.connect(host), in: owner)
        app.locationAction(.connect(host), in: owner)
        XCTAssertEqual(app.connections.count, 2)
        XCTAssertTrue(owner.connection === original)
        XCTAssertEqual(app.routes.recent.entries.map(\.host), order)
        XCTAssertEqual(owner.sidebar.list.visualEntries.suffix(2).map(\.id), order.map { .location($0) })
        wait("explicit recent connection is promoted") { app.connections.last?.model != nil && owner.sidebar.list.visualEntries.contains { if case .location(let header) = $0 { header.host == host } else { false } } }
        XCTAssertEqual(app.routes.recent.entries.first?.host, host)
        let remote = try XCTUnwrap(app.connections.first { $0.host == host })
        let header = LocationHeader(host: host, connection: remote.id, name: host.label, state: .ready)
        let menu = app.locationContextMenu(.connected(header), in: owner)
        XCTAssertEqual(menu.items.map(\.title), ["New Session", "", "Disconnect"])
        menu.performActionForItem(at: 2)
        mainQueueDrained()
        XCTAssertTrue(owner.alive)
        XCTAssertTrue(owner.connection === original)
        XCTAssertEqual(app.connections.count, 1)
        menu.performActionForItem(at: 0)
        XCTAssertTrue(owner.connection === original)
        XCTAssertTrue(owner.sidebar.list.visualEntries.contains { if case .recent(let recent) = $0 { recent.host == host } else { false } })
        app.locationAction(.removeRecent(host), in: owner)
        mainQueueDrained()
        XCTAssertFalse(app.routes.recent.entries.contains { $0.host == host })
        app.routes.clearRecent()
        mainQueueDrained()
        XCTAssertEqual(owner.sidebar.list.visualEntries.count, 3)
        XCTAssertEqual(owner.sidebar.list.visualEntries.last, .newSession(original.id))
        app.routes.remember(host)
        app.locationAction(.connect(host), in: owner)
        let attempt = try XCTUnwrap(app.connections.first { $0.host == host })
        XCTAssertTrue(attempt.isHostAttempt)
        let pendingMenu = app.locationContextMenu(.recent(.init(host: host, name: host.label, state: .connecting)), in: owner)
        XCTAssertEqual(pendingMenu.items.map(\.title), ["Connect", "", "Remove from Recent Hosts"])
        XCTAssertFalse(pendingMenu.items[0].isEnabled)
        app.routes.clearRecent()
        XCTAssertFalse(app.connections.contains { $0 === attempt })
        attempt.testDirectoryEvent(.model, generation: attempt.generation)
        mainQueueDrained()
        XCTAssertEqual(owner.sidebar.list.visualEntries.count, 3)
        XCTAssertEqual(owner.sidebar.list.visualEntries.last, .newSession(original.id))
    }

    func testLocationCreateUsesAnEmptyDirectoryAndKeepsLocalFirst() throws {
        let local = try serverWithWindows([1]), remote = try server()
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(($0.host == .local ? local : remote) + "/socket") }
        let owner = try XCTUnwrap(app.open(.local))
        defer { app.owners.forEach { $0.close() } }
        owner.sidebar.list.chooseFilter(.all)
        wait("local owner") { owner.snapshot != nil }
        let original = owner.connection
        app.routes.remember(.remote("empty"))
        app.locationAction(.connect(.remote("empty")), in: owner)
        wait("empty location") {
            guard app.connections.last?.model?.layout.layout.openSessions.isEmpty == true,
                  owner.sidebar.list.visualEntries.count == 4,
                  owner.sidebar.list.visualEntries[2] == .newSession(original.id),
                  case .location(let header) = owner.sidebar.list.visualEntries[3] else { return false }
            return header.host == .remote("empty") && header.state == .ready
        }
        let connection = try XCTUnwrap(app.connections.first { $0.host != .local })
        guard case .location(let header) = owner.sidebar.list.visualEntries[3] else { return XCTFail("Expected empty remote location") }
        app.locationContextMenu(.connected(header), in: owner).performActionForItem(at: 0)
        wait("first remote session is created") { owner.connection === connection && owner.snapshot != nil && owner.testBanner.isHidden }
        XCTAssertEqual(connection.model?.layout.layout.openSessions.count, 1)
        XCTAssertEqual(original.model?.layout.layout.openSessions.count, 1)
        wait("local remains first for a remote owner") { if case .session(let header) = owner.sidebar.list.visualEntries.first { header.target.place == original.id } else { false } }
        let outage = LocationHeader(host: connection.host, connection: connection.id, name: "empty", state: .recovering)
        XCTAssertEqual(app.locationContextMenu(.connected(outage), in: owner).items.map(\.title), ["Reconnect", "", "Disconnect"])
        let failed = RecentLocation(host: .remote("failed"), name: "failed", state: .failed("Denied"))
        XCTAssertEqual(app.locationContextMenu(.recent(failed), in: owner).items.map(\.title), ["Reconnect", "", "Remove from Recent Hosts"])
    }

    func testAllSessionsReadsDirectoriesAndRoutesExactPane() throws {
        let local = try serverWithWindows([2]), remote = try serverWithWindows([2])
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { connection in connection.testEndpoint = .unix((connection.host == .local ? local : remote) + "/socket") }
        let owner = try XCTUnwrap(app.open(.local))
        defer { app.closePalette(.moved); app.owners.forEach { $0.close() } }
        owner.sidebar.list.chooseFilter(.all)
        wait("local all-session list") { owner.snapshot != nil && owner.sidebar.list.visualEntries.count == 4 && owner.sidebar.list.visualEntries.last == .newSession(owner.connection.id) }
        app.connectMenuHost(.remote("directory-only"), in: owner)
        wait("remote directory appears without an owner") { app.connections.count == 2 && owner.sidebar.list.visualEntries.count == 8 }
        XCTAssertEqual(app.owners.count, 1)
        let directory = try XCTUnwrap(app.connections.first { $0.host != .local })
        let model = try XCTUnwrap(directory.model)
        XCTAssertNil(model.selection.pane)
        XCTAssertNil(model.selection.session)
        let session = try XCTUnwrap(model.layout.layout.openSessions.first)
        let target = SessionMenuRow.Target(place: directory.id, instance: ServerInstance(model.instance), session: session.id)
        let pane = try XCTUnwrap(session.windows.last?.panes.last)
        let window = try XCTUnwrap(model.layout.layout.windows.first { $0.panes.contains(pane) }?.id)
        XCTAssertEqual(owner.snapshot?.client.session, target.session)
        let list = owner.sidebar.list
        let recent = Host.remote("recent-only")
        app.routes.remember(recent)
        mainQueueDrained()
        XCTAssertEqual(list.visualEntries.last?.id, .location(recent))
        owner.sidebar.list.chooseFilter(.location)
        mainQueueDrained()
        XCTAssertEqual(list.visualEntries.count, 4)
        XCTAssertEqual(list.visualEntries.last, .newSession(owner.connection.id))
        owner.sidebar.list.chooseFilter(.all)
        mainQueueDrained()
        var changed = model
        let index = try XCTUnwrap(changed.panes.firstIndex { $0.id == pane })
        changed.panes[index].label = "Changed remote pane"
        directory.testDirectoryModel = changed
        mainQueueDrained()
        XCTAssertTrue(owner.sidebar.list.visualEntries.contains { if case .pane(let key, let row) = $0 { key == target && row.title == "Changed remote pane" && !row.focused && !row.grouped } else { false } })
        XCTAssertNil(directory.model?.selection.pane)
        owner.sidebar.list.toggleSession(target)
        directory.testDirectoryModel = changed
        mainQueueDrained()
        XCTAssertFalse(owner.sidebar.list.visualEntries.contains { if case .pane(let key, _) = $0 { key == target } else { false } })
        owner.sidebar.list.toggleSession(target)
        let original = owner.connection
        let menu = app.sessionContextMenu(target, in: owner)
        menu.performActionForItem(at: 0)
        guard case .sessionName(.rename(let captured, _)) = app.palettePanel?.palette.mode else { return XCTFail("Expected target rename") }
        XCTAssertEqual(captured, target)
        app.palettePanel?.palette.sessionName("remote-renamed")
        wait("directory rename without attachment") { directory.model?.layout.layout.session(target.session)?.name == "remote-renamed" }
        XCTAssertTrue(owner.connection === original)
        XCTAssertNil(directory.model?.selection.pane)
        directory.testDirectoryEvent(.failed(code: KO_ERR_REFUSED, message: "Blocked by test"), generation: directory.generation)
        XCTAssertEqual(app.sessionContextMenu(target, in: owner).items.map(\.isEnabled), [false, false])
        owner.sidebar.list.chooseFilter(.location)
        app.activateSession(.init(target: target, selection: .pane(.init(session: session.id, window: window, pane: pane))), in: owner)
        XCTAssertTrue(owner.connection === directory)
        XCTAssertFalse(owner.testBanner.isHidden)
        mainQueueDrained()
        XCTAssertEqual(list.visualEntries.first?.id, .location(directory.host))
        XCTAssertFalse(list.visualEntries.contains { if case .recent = $0 { true } else { false } })
        app.locationAction(.reconnect(directory.id), in: owner)
        wait("exact remote pane selected") { owner.connection === directory && owner.snapshot?.client.pane == pane && owner.testBanner.isHidden }
        mainQueueDrained()
        XCTAssertEqual(list.visualEntries.compactMap { if case .session(let header) = $0 { header.target } else { nil } }, [target])
        XCTAssertEqual(app.connections.count, 2)
        XCTAssertEqual(app.owners.count, 1)
        let localModel = try XCTUnwrap(original.model)
        let localSession = try XCTUnwrap(localModel.layout.layout.openSessions.first)
        let localTarget = SessionMenuRow.Target(place: original.id, instance: ServerInstance(localModel.instance), session: localSession.id)
        let existing = try XCTUnwrap(app.open(.local, initialTarget: .init(instance: localTarget.instance, session: localTarget.session)))
        wait("existing local owner") { existing.snapshot != nil && existing.testBanner.isHidden }
        let localPane = try XCTUnwrap(localSession.windows.last?.panes.last)
        let localWindow = try XCTUnwrap(localModel.layout.layout.windows.first { $0.panes.contains(localPane) }?.id)
        app.activateSession(.init(target: localTarget, selection: .pane(.init(session: localSession.id, window: localWindow, pane: localPane))), in: owner)
        wait("other owner selects exact pane") { existing.snapshot?.client.pane == localPane }
        XCTAssertTrue(owner.connection === directory)
        XCTAssertEqual(owner.snapshot?.client.pane, pane)
        XCTAssertEqual(app.owners.count, 2)
        let windows = directory.model?.layout.layout.session(target.session)?.windows.count
        app.sessionAction(target, .newWindow, in: owner)
        wait("new window selected in its session") { directory.model?.layout.layout.session(target.session)?.windows.count == (windows ?? 0) + 1 && owner.snapshot?.client.pane != pane && owner.testBanner.isHidden }
        app.sessionContextMenu(localTarget, in: owner).performActionForItem(at: 1)
        XCTAssertNotNil(owner.preparedAlert)
        XCTAssertTrue(owner.connection === directory)
        owner.respondToAlert(.alertFirstButtonReturn)
        wait("close targets the other host") { original.model?.layout.layout.openSessions.isEmpty == true && !existing.alive }
        XCTAssertTrue(owner.alive)
        XCTAssertTrue(owner.connection === directory)
        XCTAssertEqual(directory.model?.layout.layout.session(target.session)?.windows.count, (windows ?? 0) + 1)
    }

    func testSidebarFilterPersistsAndUpdatesEveryWindow() throws {
        let suite = UUID().uuidString
        let preferences = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { preferences.removePersistentDomain(forName: suite) }
        XCTAssertEqual(SidebarFilter(preferences: preferences), .session)
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let app = AppDelegate(runtime: runtime, preferences: preferences)
        let first = try XCTUnwrap(app.open(.local, start: false))
        let second = try XCTUnwrap(app.open(.remote("second"), start: false))
        defer { first.close(); second.close() }

        second.sidebar.list.chooseFilter(.location)
        XCTAssertEqual(app.sidebarFilter, .location)
        XCTAssertEqual(first.sidebar.filter, .location)
        XCTAssertEqual(second.sidebar.filter, .location)

        let reopened = AppDelegate(runtime: runtime, preferences: preferences)
        XCTAssertEqual(reopened.sidebarFilter, .location)
        let later = try XCTUnwrap(reopened.open(.local, start: false))
        defer { later.close() }
        XCTAssertEqual(later.sidebar.filter, .location)
    }

    func testDirectoryWithoutAWindowDoesNotSelectOrCreate() throws {
        let dir = try server()
        let connection = Connection(host: .local)
        connection.testEndpoint = .unix(dir + "/socket")
        var transportEvents = 0
        var sessionEvents = 0, contentEvents = 0
        connection.changed = { transportEvents += 1 }
        connection.directoryChanged = { change in
            switch change { case .sessions: sessionEvents += 1; case .content: contentEvents += 1 }
        }
        defer { connection.close() }
        connection.start()
        if case .connecting(.directory) = connection.state {} else { XCTFail("The directory has not welcomed yet") }
        let connectingEvents = transportEvents
        wait("directory receives the empty layout") { connection.testDirectoryModel != nil }
        XCTAssertEqual(transportEvents, connectingEvents + 1)
        if case .up = connection.state {} else { XCTFail("The directory welcome must make the connection ready") }
        let transportBaseline = transportEvents
        XCTAssertNil(connection.testDirectoryModel?.selection.session)
        XCTAssertNil(connection.testDirectoryModel?.selection.pane)
        XCTAssertEqual(connection.testDirectoryModel?.layout.layout.openSessions.count, 0)
        XCTAssertEqual(transportEvents, transportBaseline)
        let before = connection.testDirectoryReads
        let token = connection.generation
        connection.testDirectoryEvent(.model, generation: token)
        connection.testDirectoryEvent(.layout(revision: 0), generation: token)
        mainQueueDrained()
        XCTAssertEqual(connection.testDirectoryReads, before + 1)
        let unchanged = sessionEvents, contentBaseline = contentEvents
        var paneOnly = try XCTUnwrap(connection.model)
        paneOnly.now += 1
        connection.testDirectoryModel = paneOnly
        XCTAssertEqual(sessionEvents, unchanged)
        XCTAssertEqual(contentEvents, contentBaseline + 1)
        XCTAssertEqual(transportEvents, transportBaseline)
        let pane = #"{"pane":{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}}"#
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"directory-only","windows":[{"name":"w","tree":\#(pane)}]}]}}"#, dir: dir)
        wait("directory updates without a window") { connection.testDirectoryModel?.layout.layout.openSessions.first?.name == "directory-only" }
        XCTAssertNil(connection.testDirectoryModel?.selection.session)
        XCTAssertGreaterThan(sessionEvents, unchanged)
        XCTAssertEqual(transportEvents, transportBaseline)
    }

    func testDirectoryMenuUpdatesAndCrossPlaceFocusDoesNotSelect() throws {
        let local = try serverWithWindows([1]), remote = try serverWithWindows([1])
        let board = NSPasteboard(name: .init("directory-menu-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        let anchor = try XCTUnwrap(app.open(.local, start: false))
        anchor.connection.testEndpoint = .unix(local + "/socket")
        anchor.begin(.launch)
        let other = try XCTUnwrap(app.open(.remote("logical-remote"), start: false))
        other.connection.testEndpoint = .unix(remote + "/socket")
        other.begin(.remoteRequest)
        defer { app.closeSessionMenu(.moved); app.owners.forEach { $0.close() } }
        wait("both directories and attachments") {
            anchor.testBanner.isHidden && other.testBanner.isHidden && anchor.connection.model != nil && other.connection.model != nil
        }
        let target = SessionMenuRow.Target(place: other.connection.id, instance: try XCTUnwrap(other.snapshot).serverInstance, session: try XCTUnwrap(other.navigation.session))
        try selectionBarrier(anchor)
        try selectionBarrier(other)
        let selected = (anchor.testSelectedEvents, other.testSelectedEvents)
        let original = anchor.connection
        app.showSessionMenu(in: anchor)
        try XCTUnwrap(app.sessionMenuPanel).activate(.session(target, newWindow: false))
        XCTAssertTrue(anchor.connection === original)
        try selectionBarrier(anchor)
        try selectionBarrier(other)
        XCTAssertEqual(anchor.testSelectedEvents, selected.0 + 1)
        XCTAssertEqual(other.testSelectedEvents, selected.1 + 1)
        anchor.switchConnection(other.connection, intent: .session(.init(instance: target.instance, session: target.session)))
        wait("both windows remote") { anchor.testBanner.isHidden && anchor.connection === other.connection }
        let oldSession = try XCTUnwrap(original.model?.layout.layout.openSessions.first?.id)
        let instance = ServerInstance(try XCTUnwrap(original.model?.instance))
        let stale = SessionMenuRow.Target(place: original.id, instance: instance, session: oldSession)
        let layout = try JSONDecoder().decode(KoSchema.Snapshot.self, from: Data(output(["api", "/layout"], dir: local).utf8))
        let pane = try XCTUnwrap(layout.layout.windows.first?.panes.first)
        app.showSessionMenu(in: anchor)
        let panel = try XCTUnwrap(app.sessionMenuPanel)
        try put(#"{"revision":\#(layout.revision),"layout":{"sessions":[{"name":"directory-only","windows":[{"name":"w","tree":{"pane":"\#(pane)"}}]}]}}"#, dir: local)
        wait("the menu updates from a directory with no window") {
            panel.visualRows.contains { if case .session(_, "directory-only", _, _) = $0 { true } else { false } }
        }
        let updated = try JSONDecoder().decode(KoSchema.Snapshot.self, from: Data(output(["api", "/layout"], dir: local).utf8))
        try run(["api", "-X", "DELETE", "/sessions/\(try XCTUnwrap(updated.layout.openSessions.first?.id))"], dir: local)
        wait("local directory empty") { original.model?.layout.layout.openSessions.isEmpty == true }
        panel.activate(.session(stale, newWindow: false))
        XCTAssertTrue(anchor.connection === other.connection)
        XCTAssertTrue(anchor.notices.testTransients.entries.contains { $0.title == "The session is no longer available" })
        try run(["api", "-X", "DELETE", "/sessions/\(target.session)"], dir: remote)
        wait("last remote session closes every remote window") { !anchor.alive && !other.alive }
        XCTAssertEqual(app.connections.count, 2)
        XCTAssertTrue(app.connections.contains { $0 === original })
        XCTAssertTrue(app.connections.contains { $0 === other.connection })
    }

    func testSwitchTransfersFloatsAndLastDepartureClosesThem() throws {
        let local = try server(), remote = try serverWithWindows([1])
        let pane = #"{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}"#
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"local","windows":[{"name":"w","tree":{"pane":\#(pane)}}],"floats":[{"pane":\#(pane),"x":2,"y":2,"cols":30,"rows":8}]}]}}"#, dir: local)
        let board = NSPasteboard(name: .init("switch-floats-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        let first = try XCTUnwrap(app.open(.local, start: false))
        first.connection.testEndpoint = .unix(local + "/socket")
        first.begin(.launch)
        wait("first owns its float") { first.testBanner.isHidden && first.testSession?.hostWindows.count == 1 }
        let client = try XCTUnwrap(first.testClient)
        _ = try client.edit(try client.model().newSession("other"))
        wait("second float session") { first.connection.model?.layout.layout.openSessions.count == 2 }
        let second = try XCTUnwrap(app.open(.local, initialTarget: .init(instance: try XCTUnwrap(first.snapshot).serverInstance, session: SessionID(number: 2))))
        defer { app.owners.forEach { $0.close() } }
        wait("second follows first float owner") { second.testBanner.isHidden && second.floatOwner === first }
        let floating = try XCTUnwrap(first.testSession?.hostWindows.first)
        let connection = Connection(host: .remote("float-remote"))
        connection.testEndpoint = .unix(remote + "/socket")
        connection.start()
        defer { connection.close() }
        wait("remote directory") { connection.model?.layout.layout.openSessions.first != nil }
        let directory = try XCTUnwrap(connection.model)
        let target = WindowOwner.InitialTarget(instance: ServerInstance(directory.instance), session: try XCTUnwrap(directory.layout.layout.openSessions.first?.id))
        first.switchConnection(connection, intent: .session(target))
        wait("float transfers before first attachment closes") { first.testBanner.isHidden && second.testSession?.hostWindows.first === floating }
        XCTAssertTrue(floating.delegate === second)
        second.switchConnection(connection, intent: .session(target))
        wait("last departure closes local float") { second.testBanner.isHidden && !floating.isVisible }
        XCTAssertEqual(first.testSession?.hostWindows.count, 0)
        XCTAssertEqual(second.testSession?.hostWindows.count, 0)
    }

    func testServerSwitchUpdatesAttendanceInBothWindows() throws {
        let local = try server(), remote = try serverWithWindows([1])
        let pane = #"{"pane":{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}}"#
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"a","windows":[{"name":"watched","tree":\#(pane)}]},{"name":"other","windows":[{"name":"unattended","tree":\#(pane)}]}]}}"#, dir: local)
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(local + "/socket") }
        let owner = try XCTUnwrap(app.open(.local, start: false))
        let origin = owner.connection
        owner.testAttended = false
        owner.begin(.launch)
        defer { app.owners.forEach { $0.close() }; app.connections.forEach { $0.close() } }
        wait("the watched session") { owner.testBanner.isHidden && owner.snapshot?.sessions.count == 2 }
        let initial = try XCTUnwrap(owner.snapshot)
        let paneID = initial.client.pane
        let localTarget = WindowOwner.InitialTarget(instance: initial.serverInstance, session: initial.client.session)
        let otherTarget = WindowOwner.InitialTarget(instance: initial.serverInstance, session: initial.sessions[1].id)
        let other = try XCTUnwrap(app.open(.local, start: false, initialTarget: otherTarget))
        other.testAttended = false
        other.begin(.launch)
        wait("the other session") { other.testBanner.isHidden && other.snapshot?.client.session == otherTarget.session }
        func mark(_ window: WindowOwner) -> KoSchema.Mark? {
            window.snapshot?.sessions.flatMap(\.items).first { $0.id == paneID }?.pane.mark
        }
        try report("done", pane: paneID, on: local)
        wait("the success is unseen in both windows") { mark(owner) == .done && mark(other) == .done }
        owner.testAttended = true
        wait("the attended window marks the success seen in both") { mark(owner) == KoSchema.Mark.none_ && mark(other) == KoSchema.Mark.none_ }
        let connection = Connection(host: .remote("attendance-remote"))
        connection.testEndpoint = .unix(remote + "/socket")
        connection.start()
        defer { connection.close() }
        wait("remote directory") { connection.model?.layout.layout.openSessions.first != nil }
        let directory = try XCTUnwrap(connection.model)
        let remoteTarget = WindowOwner.InitialTarget(instance: ServerInstance(directory.instance), session: try XCTUnwrap(directory.layout.layout.openSessions.first?.id))
        owner.switchConnection(connection, intent: .session(remoteTarget))
        wait("remote attachment") { owner.testBanner.isHidden && owner.snapshot?.serverInstance == remoteTarget.instance }
        try report("error", pane: paneID, on: local)
        wait("the new failure reaches the unattended window") {
            if case .error? = other.testModel?.pane(paneID)?.status?.programStatus.records.first { return true }
            return false
        }
        XCTAssertEqual(mark(other), .failed, "the departed window no longer watches the pane")
        owner.switchConnection(origin, intent: .session(localTarget))
        wait("the attended window returns") { owner.testBanner.isHidden && owner.snapshot?.serverInstance == initial.serverInstance }
        wait("the attended return acknowledges the failure without another action") {
            mark(owner) == KoSchema.Mark.none_ && mark(other) == KoSchema.Mark.none_
        }
    }

    func testFirstSnapshotOnServerReturnKeepsOnlySeenOutcomes() throws {
        let local = try server(), remote = try server()
        let pane = #"{"pane":{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}}"#
        let exit = #"if IFS= read -r -t 45 line; then printf '\033]133;C;cmdline_url=false\007\033]133;D;1\007\033]133;A\007'; fi; exec cat"#
        let argv = try String(decoding: JSONSerialization.data(withJSONObject: ["/bin/bash", "-c", exit]), as: UTF8.self)
        let exitPane = #"{"pane":{"new":{"command":{"type":"argv","argv":\#(argv)}}}}"#
        for (dir, lastPane) in [(local, exitPane), (remote, pane)] {
            try put(#"{"revision":0,"layout":{"sessions":[{"name":"s","windows":[{"name":"visited","tree":{"split":"h","children":[\#(pane),\#(pane),\#(pane),\#(pane)]}},{"name":"other","tree":{"split":"h","children":[\#(pane),\#(lastPane)]}}]}]}}"#, dir: dir)
        }
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(($0.host == .local ? local : remote) + "/socket") }
        let owner = try XCTUnwrap(app.open(.local, start: false))
        let origin = owner.connection
        owner.testAttended = false
        owner.begin(.launch)
        defer { app.owners.forEach { $0.close() }; app.connections.forEach { $0.close() } }
        func panes(_ snapshot: Snapshot?) -> [KoSchema.PaneJson] {
            snapshot?.sessions.flatMap(\.items).map(\.pane).sorted { $0.id.number < $1.id.number } ?? []
        }
        wait("local attachment") { owner.testBanner.isHidden && panes(owner.snapshot).count == 6 }
        let initial = try XCTUnwrap(owner.snapshot)
        let ids = panes(initial).map(\.id)
        guard ids.count == 6 else { return XCTFail("Expected six panes") }
        let seenSuccess = ids[0], seenFailure = ids[1], turnsFailed = ids[2], turnsDone = ids[3]
        let unseenFailure = ids[4], newExit = ids[5]
        let oldClient = try XCTUnwrap(owner.testClient)
        let oldID = try XCTUnwrap(owner.testClientID)
        for (pane, state) in [(seenSuccess, "done"), (seenFailure, "error"), (turnsFailed, "done"), (turnsDone, "error"), (unseenFailure, "error")] {
            try report(state, pane: pane, on: local)
        }
        wait("the initial outcomes") { panes(owner.snapshot).prefix(5).map(\.mark) == [.done, .failed, .done, .failed, .failed] }
        owner.testAttended = true
        wait("only the visited window's outcomes and records are seen") {
            let rows = panes(owner.snapshot)
            return rows.prefix(5).map(\.mark) == [.none_, .none_, .none_, .none_, .failed]
                && rows.prefix(5).map(\.recordsSeen) == [true, true, true, true, false]
        }
        owner.testAttended = false
        let otherWindow = try XCTUnwrap(owner.navigation.windows.last?.id)
        owner.perform(.selectWindow(initial.client.session, otherWindow))
        wait("the owner leaves the visited panes") { owner.testNavigationIdle && owner.navigation.window == otherWindow }
        let connection = Connection(host: .remote("seen-remote"))
        connection.testEndpoint = .unix(remote + "/socket")
        connection.start()
        defer { connection.close() }
        wait("remote directory") { connection.model?.layout.layout.openSessions.first != nil }
        let directory = try XCTUnwrap(connection.model)
        let remoteTarget = WindowOwner.InitialTarget(instance: ServerInstance(directory.instance), session: try XCTUnwrap(directory.layout.layout.openSessions.first?.id))
        let localTarget = WindowOwner.InitialTarget(instance: initial.serverInstance, session: initial.client.session)
        owner.switchConnection(connection, intent: .session(remoteTarget))
        wait("remote attachment") { owner.testBanner.isHidden && owner.snapshot?.serverInstance == remoteTarget.instance }
        XCTAssertThrowsError(try oldClient.model()) { XCTAssertEqual(($0 as? KoError)?.code, KO_ERR_CLOSED) }
        let independent = try XCTUnwrap(app.open(.local, start: false, initialTarget: localTarget))
        independent.testAttended = false
        independent.begin(.launch)
        wait("another window did not inherit the first window's marks") {
            independent.testBanner.isHidden && panes(independent.snapshot).prefix(5).map(\.mark) == [.done, .failed, .done, .failed, .failed]
        }
        try report("error", pane: turnsFailed, on: local)
        try report("done", pane: turnsDone, on: local)
        let input = local + "/input.json"
        try #"{"type":"text","data":"Z28K"}"#.write(toFile: input, atomically: true, encoding: .utf8)
        try run(["api", "--input", input, "/panes/\(newExit)/input"], dir: local)
        wait("new success, failure and command exit while away") {
            panes(independent.snapshot).map(\.mark) == [.done, .failed, .failed, .done, .failed, .failed]
        }
        var first: Snapshot?
        owner.snapshotReceived = { [weak owner] in
            guard first == nil, let snapshot = owner?.snapshot, snapshot.serverInstance == initial.serverInstance,
                  !panes(snapshot).isEmpty else { return }
            first = snapshot
        }
        owner.switchConnection(origin, intent: .session(localTarget))
        wait("first local snapshot") { first != nil }
        XCTAssertEqual(panes(first).map(\.mark), [.none_, .none_, .failed, .done, .failed, .failed])
        XCTAssertEqual(panes(first).prefix(5).map(\.recordsSeen), [true, true, false, false, false])
        XCTAssertNotEqual(try XCTUnwrap(owner.testClientID), oldID)

        owner.switchConnection(connection, intent: .session(remoteTarget))
        wait("remote attachment again") { owner.testBanner.isHidden && owner.snapshot?.serverInstance == remoteTarget.instance }
        XCTAssertEqual(panes(owner.snapshot).map(\.id), ids)
        try report("done", pane: seenSuccess, on: remote)
        try report("error", pane: seenFailure, on: remote)
        wait("outcomes on the replacement server") { panes(owner.snapshot).prefix(2).map(\.mark) == [.done, .failed] }
        independent.close()
        origin.testEndpoint = .unix(remote + "/socket")
        origin.start()
        wait("local directory now reaches the replacement server") { origin.model?.instance == directory.instance }
        first = nil
        owner.snapshotReceived = { [weak owner] in
            guard first == nil, owner?.host == .local, let snapshot = owner?.snapshot, snapshot.serverInstance == remoteTarget.instance,
                  !panes(snapshot).isEmpty else { return }
            first = snapshot
        }
        owner.switchConnection(origin, intent: .session(remoteTarget))
        wait("first snapshot on the replacement server") { first != nil }
        XCTAssertEqual(panes(first).prefix(2).map(\.mark), [.done, .failed])
        XCTAssertEqual(panes(first).prefix(2).map(\.recordsSeen), [false, false])
    }

    func testSwitchRoundTripRestoresHistoryAndDisposesViews() throws {
        let local = try server(), remote = try server()
        let pane = #"{"pane":{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}}"#
        for (dir, name) in [(local, "local"), (remote, "remote")] {
            try put(#"{"revision":0,"layout":{"sessions":[{"name":"\#(name)","windows":[{"name":"first","tree":\#(pane)},{"name":"second","tree":\#(pane)}]}]}}"#, dir: dir)
        }
        let board = NSPasteboard(name: .init("switch-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        let owner = try XCTUnwrap(app.open(.local, start: false))
        let origin = owner.connection
        origin.testEndpoint = .unix(local + "/socket")
        owner.begin(.launch)
        defer { owner.close() }
        wait("local attachment") { owner.testBanner.isHidden && owner.navigation.windows.count == 2 }
        let initial = try XCTUnwrap(owner.snapshot)
        let localDraft = PromptDraft.Key(instance: initial.serverInstance, target: .init(pane: initial.client.pane, record: ""))
        origin.testPromptDrafts[localDraft] = PromptDraft(text: "local draft")
        let first = try XCTUnwrap(owner.navigation.window)
        let second = try XCTUnwrap(owner.navigation.windows.last?.id)
        owner.perform(.selectWindow(initial.client.session, second))
        wait("local second window") { owner.testNavigationIdle && owner.navigation.window == second }
        let oldClient = try XCTUnwrap(owner.testClient)
        let oldID = try XCTUnwrap(owner.testClientID)
        let status = {
            try runTool("/usr/bin/curl", ["--silent", "--max-time", "2", "--unix-socket", local + "/socket", "-H", "Ko-Client: " + oldID, "-o", "/dev/null", "-w", "%{http_code}", "http://localhost/version"], env: ["PATH": "/usr/bin:/bin", "HOME": local]).out
        }
        XCTAssertEqual(try status(), "200")
        let oldView = try XCTUnwrap(owner.testSession)
        let connection = Connection(host: .remote("logical-remote"))
        connection.testEndpoint = .unix(remote + "/socket")
        connection.start()
        defer { connection.close() }
        wait("remote directory") { connection.testDirectoryModel?.layout.layout.openSessions.first != nil }
        let model = try XCTUnwrap(connection.testDirectoryModel)
        let target = WindowOwner.InitialTarget(instance: ServerInstance(model.instance), session: try XCTUnwrap(model.layout.layout.openSessions.first?.id))
        let remoteDraft = PromptDraft.Key(instance: target.instance, target: .init(pane: try XCTUnwrap(model.panes.first?.id), record: ""))
        connection.testPromptDrafts[remoteDraft] = PromptDraft(text: "remote draft")
        owner.switchConnection(connection, intent: .session(target))
        XCTAssertEqual(owner.sidebar.sessionTitle.title, "remote")
        XCTAssertEqual(owner.sidebar.sessionTitle.hostLabel, "logical-remote")
        XCTAssertTrue(owner.sidebar.tabs.entries.isEmpty)
        XCTAssertFalse(owner.testBanner.isHidden)
        wait("named remote session") { owner.testBanner.isHidden && owner.host == connection.host && owner.navigation.session == target.session }
        XCTAssertEqual(oldView.windows.count, 0)
        XCTAssertNil(oldView.superview)
        XCTAssertFalse(owner.testClient === oldClient)
        XCTAssertThrowsError(try oldClient.model()) { XCTAssertEqual(($0 as? KoError)?.code, KO_ERR_CLOSED) }
        wait("the old client is unregistered on the server") { (try? status()) == "410" }
        owner.switchConnection(origin, intent: .session(.init(instance: initial.serverInstance, session: initial.client.session)))
        wait("local return") { owner.testBanner.isHidden && owner.host == .local }
        owner.navigateHistoryBack(nil)
        wait("local history returns to its first window") { owner.testNavigationIdle && owner.navigation.window == first }
        XCTAssertEqual(owner.host, .local)
        XCTAssertEqual(origin.testPromptDrafts[localDraft]?.text, "local draft")
        XCTAssertEqual(connection.testPromptDrafts[remoteDraft]?.text, "remote draft")
        owner.switchConnection(connection, intent: .create)
        XCTAssertEqual(owner.sidebar.sessionTitle.title, "")
        XCTAssertFalse(owner.testBanner.isHidden)
        wait("new session in the remote attachment") { owner.testBanner.isHidden && owner.snapshot?.sessions.count == 2 && owner.navigation.session != target.session }
        XCTAssertEqual(connection.testDirectoryModel?.layout.layout.openSessions.first?.name, "remote")
    }
}
