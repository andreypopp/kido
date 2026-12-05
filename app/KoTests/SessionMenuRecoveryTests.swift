import AppKit
import KoClient
import KoClientKit
import KoModel
import SidebarFeed
import XCTest
@testable import Kido

@MainActor final class SessionMenuRecoveryTests: KoTestCase {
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
        wait("second Local session") { local.connection.model?.layout.layout.sessions.count == 2 }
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
