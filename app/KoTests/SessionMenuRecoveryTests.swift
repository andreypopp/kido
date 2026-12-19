import AppKit
import KoClient
import KoClientKit
import KoModel
import SidebarFeed
import XCTest
@testable import Kido

@MainActor final class SessionMenuRecoveryTests: KoTestCase {
    func testClosedSessionOffersOnlyOpenAndDelete() throws {
        let dir = try serverWithWindows([1])
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(dir + "/socket"); $0.testServerDir = dir }
        let owner = try XCTUnwrap(app.open(.local))
        defer { app.owners.forEach { $0.close() }; app.connections.forEach { $0.close() } }
        wait("directory ready") { owner.connection.model != nil && owner.testBanner.isHidden }
        var model = try XCTUnwrap(owner.connection.model)
        let closed = KoSchema.ClosedSession(id: .init(number: 90), name: "saved", windows: ["work"])
        model.layout.layout.sessions.append(.closed(closed))
        model.outline.append(.closedSession(.init(id: closed.id, name: closed.name)))
        owner.connection.testDirectoryModel = model
        let target = SessionMenuRow.Target(place: owner.connection.id, instance: .init(model.instance), session: closed.id)
        let menu = app.sessionContextMenu(target, in: owner)
        XCTAssertEqual(menu.items.map(\.title), ["Start", "", "Delete Session…"])
        XCTAssertTrue(menu.items[1].isSeparatorItem)
        XCTAssertTrue(app.sessionEntries(owner: owner).contains { $0.id == .session(target) && $0.title == "Session · Local › saved" })
        let menus = SessionMenus()
        menus.update(owner.navigation, sessions: model.layout.layout.sessions)
        XCTAssertTrue(menus.session.items.contains { $0.title == "saved" })
        menu.performActionForItem(at: 2)
        let alert = try XCTUnwrap(owner.preparedAlert?.alert)
        XCTAssertEqual(alert.messageText, "Delete “saved”?")
        XCTAssertEqual(alert.informativeText, WindowOwner.deleteClosedSessionBody)
        XCTAssertEqual(alert.buttons.map(\.title), ["Delete", "Cancel"])
        XCTAssertTrue(alert.buttons[0].hasDestructiveAction)
        owner.respondToAlert(.alertSecondButtonReturn)
    }

    func testUserStopAndExplicitReopen() throws {
        let dir = try serverWithWindows([1])
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(dir + "/socket"); $0.testServerDir = dir }
        let owner = try XCTUnwrap(app.open(.local))
        defer { app.owners.forEach { $0.close() }; app.connections.forEach { $0.close() } }
        wait("directory ready") { owner.connection.canStop && owner.connection.model != nil && owner.testBanner.isHidden }
        let connection = owner.connection
        let client = try XCTUnwrap(owner.testClient)
        _ = try client.edit(try client.model().newSession("other"))
        wait("second session") { connection.model?.layout.layout.openSessions.count == 2 }
        let other = try XCTUnwrap(app.open(.local, initialTarget: .init(instance: try XCTUnwrap(owner.snapshot).serverInstance, session: SessionID(number: 2))))
        wait("second window") { other.testBanner.isHidden }
        wait("both layouts saved") { FileManager.default.fileExists(atPath: dir + "/sessions/session_2/layout.json") }
        let token = connection.generation
        var release: (() -> Void)?
        connection.testStopServer = { () async throws(Failure) in
            await withCheckedContinuation { continuation in release = { continuation.resume() } }
            try await KoServer.stop(dir: dir)
        }
        var completed = false
        connection.stopServer { failure in XCTAssertNil(failure); completed = true }
        wait("stop gate") { release != nil }
        if case .stopping = connection.state {} else { XCTFail("Stop must invalidate clients before the passenger completes") }
        connection.testDirectoryEvent(.failed(code: KO_ERR_NO_SERVER, message: "Ended"), generation: token)
        connection.startServer()
        if case .stopping = connection.state {} else { XCTFail("Automatic start must not interrupt a stop") }
        release?()
        wait("stop completed") { completed }
        XCTAssertFalse(serverHasListener(dir))
        XCTAssertEqual(connection.sessionPresentation, .needsUser("Stopped"))
        XCTAssertEqual(owner.testBanner.testText.title, "The local server is stopped.")
        XCTAssertEqual(owner.testBanner.testText.button, "Start")
        XCTAssertTrue(owner.alive)
        XCTAssertTrue(other.alive)
        XCTAssertEqual(other.testBanner.testText.title, "The local server is stopped.")
        connection.testEndpoint = nil
        XCTAssertTrue(app.open(.local) === owner)
        wait("explicit reopen: connection up") { connection.canStop }
        wait("explicit reopen: first window attached to session 1") {
            owner.testBanner.isHidden && owner.testModel?.selection.session == SessionID(number: 1)
        }
        wait("explicit reopen: second window attached to session 2") {
            other.testBanner.isHidden && other.testModel?.selection.session == SessionID(number: 2)
        }

        let reopened = try XCTUnwrap(owner.testClient)
        _ = try reopened.edit(try reopened.model().newSession("fallback"))
        wait("fallback layout saved") { FileManager.default.fileExists(atPath: dir + "/sessions/session_3/layout.json") }
        connection.testStopServer = nil
        var stopped = false
        connection.stopServer { failure in XCTAssertNil(failure); stopped = true }
        wait("server stopped") { stopped }
        for id in 1...2 { try FileManager.default.removeItem(atPath: dir + "/sessions/session_\(id)/layout.json") }
        for window in [owner, other] { window.testEditor { _ in throw CocoaError(.featureUnsupported) } }
        XCTAssertTrue(app.open(.local) === owner)
        wait("both windows select the saved fallback without editing the layout") {
            [owner, other].allSatisfy { $0.alive && $0.testBanner.isHidden && $0.testModel?.selection.session == SessionID(number: 3) }
        }
    }

    func testStopCompletionAfterCloseIsIgnored() throws {
        let dir = try serverWithWindows([1])
        let connection = Connection(host: .local)
        connection.testServerDir = dir
        connection.testEndpoint = .unix(dir + "/socket")
        connection.start()
        wait("ready") { connection.canStop }
        var release: (() -> Void)?
        connection.testStopServer = { () async throws(Failure) in
            await withCheckedContinuation { continuation in release = { continuation.resume() } }
        }
        var callback = false
        connection.stopServer { _ in callback = true }
        wait("stop gate") { release != nil }
        let task = connection.testTask
        connection.close()
        release?()
        var completed = false
        Task { await task?.value; completed = true }
        wait("abandoned stop ends") { completed }
        XCTAssertFalse(callback)
        XCTAssertTrue(serverHasListener(dir))
    }

    func testOtherClientStopStillRecoversAutomatically() throws {
        let dir = try serverWithWindows([1])
        let connection = Connection(host: .local)
        connection.testServerDir = dir
        connection.testEndpoint = .unix(dir + "/socket")
        defer { connection.close() }
        connection.start()
        wait("directory ready") { connection.model != nil && connection.canStop }
        let instance = connection.model?.instance
        var stopped = false
        Task {
            do throws(Failure) { try await KoServer.stop(dir: dir) }
            catch { XCTFail(error.message) }
            stopped = true
        }
        wait("other client stop") { stopped }
        wait("fresh server without user action") { connection.canStop && connection.model?.instance != nil && connection.model?.instance != instance }
    }

    func testWindowlessStopFailureShowsModalAlert() throws {
        let dir = try serverWithWindows([1])
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(dir + "/socket"); $0.testServerDir = dir }
        let owner = try XCTUnwrap(app.open(.local))
        let connection = owner.connection
        defer { app.owners.forEach { $0.close() }; app.connections.forEach { $0.close() } }
        wait("ready") { connection.canStop && owner.testBanner.isHidden }
        owner.close()
        connection.testStopServer = { () async throws(Failure) in throw Failure(message: "Stop refused") }
        var alerts: [(String, String)] = []
        app.testStopAlert = { alert in
            alerts.append((alert.messageText, alert.informativeText))
            if alerts.count == 1 {
                XCTAssertEqual(alert.buttons.map(\.title), ["Cancel", "Stop Server"])
                XCTAssertEqual(alert.buttons[0].keyEquivalent, "\r")
                XCTAssertEqual(alert.buttons[1].keyEquivalent, "")
                return .alertSecondButtonReturn
            }
            return .alertFirstButtonReturn
        }
        app.confirmStopServer(connection, owner: nil)
        wait("failure alert") { alerts.count == 2 }
        XCTAssertEqual(alerts[0].0, "Stop the local ko server?")
        XCTAssertEqual(alerts[0].1, WindowOwner.restartWarning)
        XCTAssertEqual(alerts[1].0, "Could not stop the ko server")
        XCTAssertEqual(alerts[1].1, "Stop refused")
        XCTAssertTrue(serverHasListener(dir))
    }

    func testStopFailureResumesConnection() throws {
        let dir = try serverWithWindows([1])
        let connection = Connection(host: .local)
        connection.testServerDir = dir
        connection.testEndpoint = .unix(dir + "/socket")
        defer { connection.close() }
        connection.start()
        wait("ready") { connection.canStop }
        connection.testStopServer = { () async throws(Failure) in throw Failure(message: "Stop refused") }
        var failure: Failure?
        connection.stopServer { failure = $0 }
        wait("failure delivered") { failure != nil }
        XCTAssertEqual(failure?.message, "Stop refused")
        wait("connection resumed") { connection.canStop }
        XCTAssertTrue(serverHasListener(dir))
    }

    func testWelcomeBeforeStartCompletionStaysReady() throws {
        let dir = try serverWithWindows([1])
        let connection = Connection(host: .local)
        connection.testServerDir = dir
        connection.testEndpoint = .unix(dir + "/socket")
        defer { connection.close() }
        connection.start()
        wait("directory ready") { if case .up = connection.state { true } else { false } }
        var release: (() -> Void)?
        connection.testStartServerGate = { await withCheckedContinuation { continuation in release = { continuation.resume() } } }
        connection.testDirectoryEvent(.failed(code: KO_ERR_NO_SERVER, message: "Server ended"), generation: connection.generation)
        wait("start task reaches its gate") { release != nil }
        if case .connecting(.start) = connection.state {} else { XCTFail("The start must still be in progress") }
        connection.testDirectoryEvent(.welcome(client: "directory", fresh: true), generation: connection.generation)
        if case .up = connection.state {} else { XCTFail("A directory welcome makes the connection ready") }
        let task = connection.testTask
        var completed = false
        Task { await task?.value; completed = true }
        release?(); release = nil
        wait("start completes after the welcome") { completed }
        if case .up = connection.state {} else { XCTFail("Start completion must not replace readiness") }
    }

    func testDisconnectCancelsSheetOnAnotherPlacesWindow() throws {
        let dir = try serverWithWindows([1])
        let board = NSPasteboard(name: .init("disconnect-sheet-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(dir + "/socket") }
        let local = try XCTUnwrap(app.open(.local))
        wait("first Local attachment") { local.testBanner.isHidden }
        let client = try XCTUnwrap(local.testClient)
        _ = try client.edit(try client.model().newSession("other"))
        wait("second Local session") { local.connection.model?.layout.layout.openSessions.count == 2 }
        let otherLocal = try XCTUnwrap(app.open(.local, initialTarget: .init(instance: try XCTUnwrap(local.snapshot).serverInstance, session: SessionID(number: 2))))
        let remote = try XCTUnwrap(app.open(.remote("devbox")))
        defer { app.closeSessionMenu(.moved); app.owners.forEach { $0.close() }; app.connections.forEach { $0.close() } }
        wait("all three attachments") { local.testBanner.isHidden && otherLocal.testBanner.isHidden && remote.testBanner.isHidden && remote.connection.model != nil }
        let connection = remote.connection
        remote.close()
        connection.testDirectoryEvent(.mismatch(code: KO_ERR_PROTOCOL_MISMATCH, server: KoClient.version, own: KoClient.version), generation: connection.generation)
        app.showSessionMenu(in: local)
        try XCTUnwrap(app.sessionMenuPanel).activate(.reconnect(connection.id))
        XCTAssertNotNil(local.preparedAlert)
        XCTAssertEqual(local.host, .local)
        let abandoned = try XCTUnwrap(local.preparedAlert).respond
        app.showSessionMenu(in: otherLocal)
        try XCTUnwrap(app.sessionMenuPanel).activate(.disconnect(connection.id))
        XCTAssertNil(local.preparedAlert)
        XCTAssertNil(local.sheet)
        XCTAssertTrue(local.alive)
        XCTAssertTrue(otherLocal.alive)
        XCTAssertTrue(local.testBanner.isHidden)
        XCTAssertFalse(app.connections.contains { $0 === connection })
        abandoned(.alertFirstButtonReturn)
        XCTAssertNil(local.preparedAlert)
        XCTAssertTrue(serverHasListener(dir))
    }

    func testLocalRefusalGroupReconnectRestartsServer() throws {
        let dir = try serverWithWindows([1])
        let board = NSPasteboard(name: .init("refusal-group-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(dir + "/socket"); $0.testServerDir = dir }
        let owner = try XCTUnwrap(app.open(.local))
        defer { app.closeSessionMenu(.moved); app.owners.forEach { $0.close() }; app.connections.forEach { $0.close() } }
        wait("local attachment") { owner.testBanner.isHidden && owner.connection.model != nil }
        owner.connection.testDirectoryEvent(.failed(code: KO_ERR_REFUSED, message: "Refused"), generation: owner.connection.generation)
        app.showSessionMenu(in: owner)
        let panel = try XCTUnwrap(app.sessionMenuPanel)
        panel.activate(.reconnect(owner.connection.id))
        if case .connecting(.restart) = owner.connection.state {} else { XCTFail("Local refusal requires Restart Server") }
        XCTAssertTrue(app.sessionMenuPanel === panel)
    }
}
