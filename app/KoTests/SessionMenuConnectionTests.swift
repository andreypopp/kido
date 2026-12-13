import AppKit
import KoClient
import KoClientKit
import KoModel
import KidoPairing
import SidebarFeed
import XCTest
@testable import Kido

@MainActor final class SessionMenuConnectionTests: KoTestCase {
    func testConnectInPlaceFailureRetryPersistenceAndDisconnect() throws {
        let local = try serverWithWindows([1]), remote = try serverWithWindows([1])
        let board = NSPasteboard(name: .init("menu-connect-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)), routes: WindowRoutes(preferences: nil))
        var release: (() -> Void)?
        var attempts = 0
        app.testConfigureConnection = { connection in
            if connection.host == .local { connection.testEndpoint = .unix(local + "/socket") }
            else if connection.host == .remote("existing") { connection.testEndpoint = .unix(remote + "/socket") }
            else {
                connection.testConnect = { () async throws(Failure) -> KoEndpoint in
                    attempts += 1
                    if attempts == 1 {
                        await withCheckedContinuation { continuation in release = { continuation.resume() } }
                        throw Failure(message: "Connection timed out")
                    }
                    return .unix(remote + "/socket")
                }
            }
        }
        let anchor = try XCTUnwrap(app.open(.local))
        let existing = try XCTUnwrap(app.open(.remote("existing")))
        defer {
            release?()
            app.closeSessionMenu(.moved)
            app.owners.forEach { $0.close() }
            app.connections.forEach { $0.close() }
        }
        wait("both initial groups") { anchor.testBanner.isHidden && existing.testBanner.isHidden && existing.connection.model != nil }
        let existingConnection = existing.connection
        existing.close()
        XCTAssertTrue(app.connections.contains { $0 === existingConnection })
        XCTAssertNotNil(existingConnection.model)
        let selected = anchor.navigation.session
        app.routes.remember(.remote("build-vm"))
        app.showSessionMenu(in: anchor)
        let panel = try XCTUnwrap(app.sessionMenuPanel)
        panel.activate(.host("ssh:build-vm"))
        wait("gated host attempt") { release != nil }
        XCTAssertTrue(app.sessionMenuPanel === panel)
        XCTAssertTrue(panel.visualRows.contains(.host("ssh:build-vm", "build-vm", .connecting)))
        panel.activate(.host("ssh:build-vm"))
        XCTAssertEqual(attempts, 1)
        release?(); release = nil
        wait("failure reason in the same menu") { panel.visualRows.contains(.host("ssh:build-vm", "build-vm", .failed("Connection timed out"))) }
        XCTAssertTrue(app.paletteEntries(owner: anchor, responder: nil).contains { $0.id == .host(.remote("build-vm")) })
        panel.activate(.host("ssh:build-vm"))
        wait("connected group replaces the host row") { app.connections.last?.model != nil && app.connections.last?.host == .remote("build-vm") }
        let connection = try XCTUnwrap(app.connections.last)
        XCTAssertFalse(app.paletteEntries(owner: anchor, responder: nil).contains { $0.id == .host(.remote("build-vm")) })
        XCTAssertTrue(app.sessionMenuPanel === panel)
        XCTAssertTrue(app.owners.filter(\.alive).elementsEqual([anchor], by: { $0 === $1 }))
        XCTAssertEqual(anchor.navigation.session, selected)
        let headers = panel.visualRows.compactMap { row -> UUID? in if case .header(let id, _, _) = row { id } else { nil } }
        XCTAssertEqual(headers, [anchor.connection.id, existingConnection.id, connection.id])
        XCTAssertFalse(panel.visualRows.contains { if case .host("ssh:build-vm", _, _) = $0 { true } else { false } })
        let first = try XCTUnwrap(app.open(connection.host))
        wait("first disconnect attachment") { first.testBanner.isHidden }
        let client = try XCTUnwrap(first.testClient)
        _ = try client.edit(try client.model().newSession("other"))
        wait("second disconnect session") { connection.model?.layout.layout.openSessions.count == 2 }
        let second = try XCTUnwrap(app.open(connection.host, initialTarget: .init(instance: try XCTUnwrap(first.snapshot).serverInstance, session: SessionID(number: 2))))
        wait("both host attachments") { first.testBanner.isHidden && second.testBanner.isHidden }
        panel.activate(.disconnect(connection.id))
        XCTAssertFalse(first.alive)
        XCTAssertFalse(second.alive)
        XCTAssertTrue(anchor.alive)
        XCTAssertTrue(app.connections.contains { $0 === existingConnection })
        XCTAssertFalse(app.connections.contains { $0 === connection })
        XCTAssertTrue(panel.visualRows.contains(.host("ssh:build-vm", "build-vm", .idle)))
        XCTAssertTrue(serverHasListener(remote))
    }

    func testAbandonedSheetClaimCannotActOnTheSameOwnersNextSheet() throws {
        let connection = Connection(host: .remote("devbox"))
        defer { connection.close() }
        connection.testDirectoryEvent(.mismatch(code: KO_ERR_PROTOCOL_MISMATCH, server: KoClient.version, own: KoClient.version), generation: connection.generation)
        let first = try XCTUnwrap(connection.askForSheet())
        XCTAssertNil(connection.askForSheet())
        connection.finishSheet(first, dismissed: false)
        let second = try XCTUnwrap(connection.askForSheet())
        XCTAssertNotEqual(first, second)
        XCTAssertFalse(connection.accepts(first))
        connection.finishSheet(first, dismissed: true)
        XCTAssertTrue(connection.accepts(second))
        connection.finishSheet(second, dismissed: true)
        XCTAssertNil(connection.askForSheet())
    }

    func testMenuMismatchUsesRequesterAndReleasesAbandonedClaim() throws {
        let local = try serverWithWindows([1]), mismatch = try mismatchServer()
        let board = NSPasteboard(name: .init("menu-requester-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)), routes: WindowRoutes(preferences: nil))
        app.testConfigureConnection = { $0.testEndpoint = .unix(($0.host == .local ? local : mismatch) + "/socket") }
        let first = try XCTUnwrap(app.open(.local))
        defer { app.closeSessionMenu(.moved); app.owners.forEach { $0.close() }; app.connections.forEach { $0.close() } }
        wait("requesting local window") { first.testBanner.isHidden }
        app.routes.remember(.remote("incompatible"))
        app.showSessionMenu(in: first)
        try XCTUnwrap(app.sessionMenuPanel).activate(.host("ssh:incompatible"))
        wait("mismatch sheet on the menu requester") { first.preparedAlert != nil }
        XCTAssertNil(app.sessionMenuPanel)
        XCTAssertEqual(first.host, .local)
        XCTAssertEqual(app.owners.filter(\.alive).count, 1)
        let abandoned = try XCTUnwrap(first.preparedAlert).respond
        let connection = try XCTUnwrap(app.connections.first { $0.host == .remote("incompatible") })
        let generation = connection.generation
        first.close()
        let next = try XCTUnwrap(app.open(.local))
        XCTAssertNil(next.preparedAlert)
        app.showSessionMenu(in: next)
        try XCTUnwrap(app.sessionMenuPanel).activate(.host("ssh:incompatible"))
        XCTAssertNotNil(next.preparedAlert)
        XCTAssertNil(app.sessionMenuPanel)
        XCTAssertEqual(next.host, .local)
        abandoned(.alertFirstButtonReturn)
        XCTAssertEqual(connection.generation, generation)
        XCTAssertNotNil(next.preparedAlert)
        next.respondToAlert(.alertSecondButtonReturn)
        XCTAssertTrue(next.alive)
        XCTAssertTrue(next.testBanner.isHidden)
        let later = try XCTUnwrap(app.open(.remote("later"), start: false))
        later.connection.testEndpoint = .unix(local + "/socket")
        later.begin(.launch)
        wait("later connection lists its group") { later.connection.model != nil }
        connection.testEndpoint = .unix(local + "/socket")
        connection.start()
        wait("the former failed attempt becomes a group without a menu requester") { connection.model != nil }
        XCTAssertTrue(app.connections.last === connection)
    }

    func testIdentityCloseOnlyClosesThePresentingWindow() throws {
        let dir = try serverWithWindows([1])
        let board = NSPasteboard(name: .init("menu-identity-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(dir + "/socket") }
        let host = Host.tls(try ServerName("example.com"))
        let first = try XCTUnwrap(app.open(host))
        wait("first identity attachment") { first.testBanner.isHidden }
        let client = try XCTUnwrap(first.testClient)
        _ = try client.edit(try client.model().newSession("other"))
        wait("second identity session") { first.connection.model?.layout.layout.openSessions.count == 2 }
        let second = try XCTUnwrap(app.open(host, initialTarget: .init(instance: try XCTUnwrap(first.snapshot).serverInstance, session: SessionID(number: 2))))
        defer { app.owners.forEach { $0.close() }; app.connections.forEach { $0.close() } }
        wait("both TLS test attachments") { first.testBanner.isHidden && second.testBanner.isHidden }
        first.connection.testDirectoryEvent(.failed(code: KO_ERR_IDENTITY, message: "Revoked"), generation: first.connection.generation)
        XCTAssertEqual(first.connection.menuFailureReason, "example.com does not accept this Mac's certificate")
        let presenting = try XCTUnwrap([first, second].first { $0.preparedAlert != nil })
        let remaining = presenting === first ? second : first
        XCTAssertFalse(remaining.testBanner.isHidden)
        presenting.respondToAlert(.alertSecondButtonReturn)
        XCTAssertFalse(presenting.alive)
        XCTAssertTrue(remaining.alive)
        XCTAssertFalse(remaining.testBanner.isHidden)
        XCTAssertNil(remaining.preparedAlert)
        XCTAssertTrue(app.connections.contains { $0 === remaining.connection })
    }

    func testSharedMismatchSheetReconnectAndLatePresentation() throws {
        let local = try serverWithWindows([1]), remote = try serverWithWindows([1])
        let board = NSPasteboard(name: .init("menu-sheet-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(($0.host == .local ? local : remote) + "/socket") }
        let anchor = try XCTUnwrap(app.open(.local))
        let first = try XCTUnwrap(app.open(.remote("devbox")))
        wait("first mismatch attachment") { first.testBanner.isHidden }
        let client = try XCTUnwrap(first.testClient)
        _ = try client.edit(try client.model().newSession("other"))
        wait("second mismatch session") { first.connection.model?.layout.layout.openSessions.count == 2 }
        let second = try XCTUnwrap(app.open(.remote("devbox"), initialTarget: .init(instance: try XCTUnwrap(first.snapshot).serverInstance, session: SessionID(number: 2))))
        defer { app.closeSessionMenu(.moved); app.owners.forEach { $0.close() }; app.connections.forEach { $0.close() } }
        wait("three attachments") { anchor.testBanner.isHidden && first.testBanner.isHidden && second.testBanner.isHidden && first.connection.model != nil }
        let connection = first.connection
        let before = (try XCTUnwrap(first.testClient), try XCTUnwrap(second.testClient))
        connection.testDirectoryEvent(.mismatch(code: KO_ERR_PROTOCOL_MISMATCH, server: KoClient.version, own: KoClient.version), generation: connection.generation)
        let presenting = try XCTUnwrap([first, second].first { $0.preparedAlert != nil })
        XCTAssertEqual([first, second].filter { $0.preparedAlert != nil }.count, 1)
        presenting.respondToAlert(.alertFirstButtonReturn)
        wait("Reconnect attaches both clients") {
            first.testBanner.isHidden && second.testBanner.isHidden && first.testClient !== before.0 && second.testClient !== before.1
                && first.snapshot?.client.session == SessionID(number: 1) && second.snapshot?.client.session == SessionID(number: 2)
        }
        XCTAssertNotNil(connection.model)
        first.close(); second.close()
        connection.testDirectoryEvent(.mismatch(code: KO_ERR_PROTOCOL_MISMATCH, server: KoClient.version, own: KoClient.version), generation: connection.generation)
        XCTAssertNil(anchor.preparedAlert)
        let model = try XCTUnwrap(connection.model)
        let target = SessionMenuRow.Target(place: connection.id, instance: ServerInstance(model.instance), session: try XCTUnwrap(model.layout.layout.openSessions.first?.id))
        app.showSessionMenu(in: anchor)
        try XCTUnwrap(app.sessionMenuPanel).activate(.session(target, newWindow: false))
        XCTAssertNil(app.sessionMenuPanel)
        XCTAssertTrue(anchor.connection === connection)
        XCTAssertNotNil(anchor.preparedAlert)
        anchor.respondToAlert(.alertSecondButtonReturn)
        XCTAssertTrue(anchor.alive)
        XCTAssertFalse(anchor.testBanner.isHidden)
    }
}
