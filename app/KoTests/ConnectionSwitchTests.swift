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
        wait("second palette session") { anchor.connection.model?.layout.layout.sessions.count == 2 }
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

    func testDirectoryWithoutAWindowDoesNotSelectOrCreate() throws {
        let dir = try server()
        let connection = Connection(host: .local)
        connection.testEndpoint = .unix(dir + "/socket")
        var transportEvents = 0
        var sessionEvents = 0
        connection.changed = { transportEvents += 1 }
        connection.sessionsChanged = { _ in sessionEvents += 1 }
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
        XCTAssertEqual(connection.testDirectoryModel?.layout.layout.sessions.count, 0)
        XCTAssertEqual(transportEvents, transportBaseline)
        let before = connection.testDirectoryReads
        let token = connection.generation
        connection.testDirectoryEvent(.model, generation: token)
        connection.testDirectoryEvent(.layout(revision: 0), generation: token)
        mainQueueDrained()
        XCTAssertEqual(connection.testDirectoryReads, before + 1)
        let unchanged = sessionEvents
        var paneOnly = try XCTUnwrap(connection.model)
        paneOnly.now += 1
        connection.testDirectoryModel = paneOnly
        XCTAssertEqual(sessionEvents, unchanged)
        XCTAssertEqual(transportEvents, transportBaseline)
        let pane = #"{"pane":{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}}"#
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"directory-only","windows":[{"name":"w","tree":\#(pane)}]}]}}"#, dir: dir)
        wait("directory updates without a window") { connection.testDirectoryModel?.layout.layout.sessions.first?.name == "directory-only" }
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
        let oldSession = try XCTUnwrap(original.model?.layout.layout.sessions.first?.id)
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
        try run(["api", "-X", "DELETE", "/sessions/\(try XCTUnwrap(updated.layout.sessions.first?.id))"], dir: local)
        wait("local directory empty") { original.model?.layout.layout.sessions.isEmpty == true }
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
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"local","windows":[{"name":"w","tree":{"pane":\#(pane)},"floats":[{"pane":\#(pane),"x":2,"y":2,"cols":30,"rows":8}]}]}]}}"#, dir: local)
        let board = NSPasteboard(name: .init("switch-floats-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        let first = try XCTUnwrap(app.open(.local, start: false))
        first.connection.testEndpoint = .unix(local + "/socket")
        first.begin(.launch)
        wait("first owns its float") { first.testBanner.isHidden && first.testSession?.hostWindows.count == 1 }
        let client = try XCTUnwrap(first.testClient)
        _ = try client.edit(try client.model().newSession("other"))
        wait("second float session") { first.connection.model?.layout.layout.sessions.count == 2 }
        let second = try XCTUnwrap(app.open(.local, initialTarget: .init(instance: try XCTUnwrap(first.snapshot).serverInstance, session: SessionID(number: 2))))
        defer { app.owners.forEach { $0.close() } }
        wait("second follows first float owner") { second.testBanner.isHidden && second.floatOwner === first }
        let floating = try XCTUnwrap(first.testSession?.hostWindows.first)
        let connection = Connection(host: .remote("float-remote"))
        connection.testEndpoint = .unix(remote + "/socket")
        connection.start()
        defer { connection.close() }
        wait("remote directory") { connection.model?.layout.layout.sessions.first != nil }
        let directory = try XCTUnwrap(connection.model)
        let target = WindowOwner.InitialTarget(instance: ServerInstance(directory.instance), session: try XCTUnwrap(directory.layout.layout.sessions.first?.id))
        first.switchConnection(connection, intent: .session(target))
        wait("float transfers before first attachment closes") { first.testBanner.isHidden && second.testSession?.hostWindows.first === floating }
        XCTAssertTrue(floating.delegate === second)
        second.switchConnection(connection, intent: .session(target))
        wait("last departure closes local float") { second.testBanner.isHidden && !floating.isVisible }
        XCTAssertEqual(first.testSession?.hostWindows.count, 0)
        XCTAssertEqual(second.testSession?.hostWindows.count, 0)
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
        wait("remote directory") { connection.testDirectoryModel?.layout.layout.sessions.first != nil }
        let model = try XCTUnwrap(connection.testDirectoryModel)
        let target = WindowOwner.InitialTarget(instance: ServerInstance(model.instance), session: try XCTUnwrap(model.layout.layout.sessions.first?.id))
        let remoteDraft = PromptDraft.Key(instance: target.instance, target: .init(pane: try XCTUnwrap(model.panes.first?.id), record: ""))
        connection.testPromptDrafts[remoteDraft] = PromptDraft(text: "remote draft")
        owner.switchConnection(connection, intent: .session(target))
        XCTAssertEqual(owner.sidebar.sessionTitle.title, "remote")
        XCTAssertEqual(owner.sidebar.sessionTitle.identity, "logical-remote")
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
        XCTAssertEqual(connection.testDirectoryModel?.layout.layout.sessions.first?.name, "remote")
    }
}
