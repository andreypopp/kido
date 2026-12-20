import AppKit
import KoClient
import KoClientKit
import KoModel
import SidebarFeed
import XCTest
@testable import Kido

@MainActor final class SessionRestoreTests: KoTestCase {
    func testCoreReconnectReportsOneFailedRestore() throws {
        let dir = try server()
        let program = dir + "/saved-page"
        try "#!/bin/sh\nexec /bin/sleep 60\n".write(toFile: program, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: program)
        try put("{\"revision\":0,\"layout\":{\"sessions\":[{\"name\":\"saved page\",\"windows\":[{\"tree\":{\"pane\":{\"new\":{\"command\":{\"type\":\"page\",\"argv\":[\"\(program)\"]}}}}}]}]}}", dir: dir)
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let connection = Connection(host: .local)
        connection.testServerDir = dir
        connection.testEndpoint = .unix(dir + "/socket")
        let owner = privateOwner(host: .local, connection: connection, runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)), start: false)
        defer { owner.close(); connection.close() }
        owner.begin(.launch)
        wait("the page is selected and saved") { owner.testModel?.selection.session == SessionID(number: 1) && FileManager.default.fileExists(atPath: dir + "/sessions/session_1/layout.json") }
        let instance = try XCTUnwrap(owner.testModel?.instance)
        let client = try XCTUnwrap(owner.testClient)
        try FileManager.default.removeItem(atPath: program)
        try offMain("restart without the saved program") { try KoClient.stopServer(dir: dir) }
        wait("a failed core reconnect gives its reason") { owner.testModel?.instance != nil && owner.testModel?.instance != instance && owner.notices.testTransients.entries.contains { $0.title == "Kido did not start saved page" } }
        XCTAssertEqual(owner.notices.testTransients.entries.filter { $0.title == "Kido did not start saved page" }.count, 1)
        XCTAssertTrue(owner.testModel?.layout.layout.openSessions.isEmpty == true)
        XCTAssertFalse(owner.openingSessions.contains(.init(number: 1)))
        XCTAssertTrue(owner.testClient === client)
        let log = try String(contentsOfFile: dir + "/log", encoding: .utf8)
        XCTAssertEqual(log.components(separatedBy: "saved open ").count - 1, 1)
    }

    func testQueuedModelReadDoesNotCompleteReconnectGreeting() throws {
        let dir = try serverWithWindows([1])
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let connection = Connection(host: .local)
        connection.testServerDir = dir
        connection.testEndpoint = .unix(dir + "/socket")
        let owner = privateOwner(host: .local, connection: connection, runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        defer { owner.close(); connection.close() }
        let session = SessionID(number: 1)
        wait("the owner shows the session and the directory is up") {
            guard case .up = connection.state else { return false }
            return owner.testModel?.selection.session == session
        }

        owner.testReceive(.model)
        owner.testReceive(.failed(code: KO_ERR_CLOSED, message: "server closed"))
        XCTAssertTrue(owner.openingSessions.contains(session))
        mainQueueDrained()
        XCTAssertEqual(owner.openingSessions.latestName, "s", "A model read from the lost link must not complete the reconnect greeting.")
    }

    func testAppRestartKeepsEachClientsPaneInOneSession() throws {
        let dir = try serverWithWindows([2])
        let suite = "restore-panes-" + UUID().uuidString
        let preferences = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { preferences.removePersistentDomain(forName: suite) }
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let connection = Connection(host: .local)
        connection.testServerDir = dir
        connection.testEndpoint = .unix(dir + "/socket")
        let first = privateOwner(host: .local, connection: connection, runtime: runtime, start: false, preferences: preferences)
        let second = privateOwner(host: .local, connection: connection, runtime: runtime, start: false, preferences: preferences)
        defer { first.close(); second.close(); connection.close() }
        first.begin(.launch)
        second.begin(.launch)
        wait("both clients ready") { first.testModel?.selection.pane != nil && second.testModel?.selection.pane != nil && connection.canStop }
        let firstPane = PaneID(number: 1), secondPane = PaneID(number: 2)
        first.perform(.jump(.init(session: .init(number: 1), window: .init(number: 1), pane: firstPane)))
        second.perform(.jump(.init(session: .init(number: 1), window: .init(number: 1), pane: secondPane)))
        wait("clients show different panes") { first.testModel?.selection.pane == firstPane && second.testModel?.selection.pane == secondPane }
        wait("the pane layout is saved") { FileManager.default.fileExists(atPath: dir + "/sessions/session_1/layout.json") }
        let instance = try XCTUnwrap(first.testModel?.instance)
        first.restartServer()
        wait("both clients restart") { first.testModel?.instance != nil && first.testModel?.instance != instance && second.testModel?.instance == first.testModel?.instance }
        wait("each client keeps its pane") { first.testModel?.selection.pane == firstPane && second.testModel?.selection.pane == secondPane }
        XCTAssertEqual(first.testModel?.selection.pane, firstPane)
        XCTAssertEqual(second.testModel?.selection.pane, secondPane)
    }

    func testDeletedRememberedSessionFallsBackToAClosedSession() throws {
        let dir = try serverWithWindows([1])
        let seed = try connect(dir) { _ in }
        _ = try seed.edit(try seed.model().newSession("other"))
        seed.close()
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let connection = Connection(host: .local)
        connection.testServerDir = dir
        connection.testEndpoint = .unix(dir + "/socket")
        let owner = privateOwner(host: .local, connection: connection, runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)), start: false)
        defer { owner.close(); connection.close() }
        owner.begin(.launch)
        wait("first ready") { owner.testModel?.selection.session == SessionID(number: 1) && connection.canStop }
        owner.perform(.selectSession(.init(number: 2)))
        wait("other selected") { owner.testModel?.selection.session == SessionID(number: 2) }
        wait("both layouts are saved") { FileManager.default.fileExists(atPath: dir + "/sessions/session_1/layout.json") && FileManager.default.fileExists(atPath: dir + "/sessions/session_2/layout.json") }
        var stopped = false
        connection.stopServer { failure in XCTAssertNil(failure); stopped = true }
        wait("client is away") { stopped }
        _ = try server(at: dir)
        try run(["api", "-X", "DELETE", "/sessions/session_2"], dir: dir)
        try offMain("stop after deleting the remembered session") { try KoClient.stopServer(dir: dir) }
        wait("other server stopped") { !serverHasListener(dir) }
        owner.start()
        wait("the first closed session opens") { owner.testModel?.selection.session == SessionID(number: 1) && owner.testBanner.isHidden }
        XCTAssertEqual(owner.testModel?.selection.session, SessionID(number: 1))
        XCTAssertFalse(owner.notices.testTransients.entries.contains { $0.title.hasPrefix("Kido did not start") })
    }

    func testHistoryAndPaneMemoryAreScopedToTheIDSpace() throws {
        let space = try XCTUnwrap(IDSpace(wire: "0123456789abcdef0123456789abcdef"))
        let other = try XCTUnwrap(IDSpace(wire: "fedcba9876543210fedcba9876543210"))
        var memory = WindowOwner.History(idSpace: space)
        let first = Snapshot.Position(session: .init(number: 1), window: .init(number: 1), pane: .init(number: 1))
        let second = Snapshot.Position(session: .init(number: 2), window: .init(number: 2), pane: .init(number: 2))
        memory.navigation.push(first)
        memory.navigation.push(second)
        memory.sessionPanes[first.session] = first.pane
        XCTAssertTrue(memory.join(space))
        XCTAssertEqual(memory.navigation.target(.back), first)
        XCTAssertEqual(memory.sessionPanes, [first.session: first.pane])
        XCTAssertFalse(memory.join(other))
        XCTAssertTrue(memory.navigation.isEmpty)
        XCTAssertTrue(memory.sessionPanes.isEmpty)
        XCTAssertEqual(memory.idSpace, other)
    }

    func testHistoryIsClearedWhenTheServerChangesIDSpace() throws {
        let dir = try serverWithWindows([1])
        let seed = try connect(dir) { _ in }
        _ = try seed.edit(try seed.model().newSession("other"))
        wait("both layouts saved") { FileManager.default.fileExists(atPath: dir + "/sessions/session_2/layout.json") }
        seed.close()
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let connection = Connection(host: .local)
        connection.testServerDir = dir
        connection.testEndpoint = .unix(dir + "/socket")
        let owner = privateOwner(host: .local, connection: connection, runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)), start: false)
        defer { owner.close(); connection.close() }
        owner.begin(.launch)
        wait("first ready") { owner.testModel?.selection.session == SessionID(number: 1) && connection.canStop }
        owner.perform(.selectSession(.init(number: 2)))
        wait("history has both sessions") { owner.testModel?.selection.session == SessionID(number: 2) && owner.canGo(.back) }
        let oldSpace = try XCTUnwrap(owner.testModel?.idSpace)
        var stopped = false
        connection.stopServer { failure in XCTAssertNil(failure); stopped = true }
        wait("server stopped by the user") { stopped }
        try FileManager.default.removeItem(atPath: dir + "/sessions/id-space.json")
        owner.start()
        wait("the new id space opens the first session") { owner.testModel?.idSpace != nil && owner.testModel?.idSpace != oldSpace && owner.testModel?.selection.session == SessionID(number: 1) }
        XCTAssertNil(owner.testHistory.target(.back))
        XCTAssertNil(owner.testHistory.target(.forward))
        if let current = owner.testHistory.current {
            XCTAssertEqual(current, owner.snapshot?.client)
            XCTAssertEqual(current.session, SessionID(number: 1))
        }
        XCTAssertFalse(owner.canGo(.back))
        XCTAssertEqual(owner.testModel?.layout.layout.closedSessions, [SessionID(number: 2)])
    }

    func testTwoWindowsKeepTheirSessionsAcrossRestart() throws {
        let dir = try serverWithWindows([1])
        let seed = try connect(dir) { _ in }
        _ = try seed.edit(try seed.model().newSession("other"))
        let instance = ServerInstance(try seed.model().instance)
        wait("both sessions saved") { FileManager.default.fileExists(atPath: dir + "/sessions/session_2/layout.json") }
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let connection = Connection(host: .local)
        connection.testServerDir = dir
        connection.testEndpoint = .unix(dir + "/socket")
        let first = privateOwner(host: .local, connection: connection, runtime: runtime, start: false)
        let second = privateOwner(host: .local, connection: connection, runtime: runtime, start: false)
        defer { first.close(); second.close(); connection.close() }
        first.selectInitially(.init(instance: instance, session: .init(number: 1)))
        second.selectInitially(.init(instance: instance, session: .init(number: 2)))
        first.begin(.launch)
        second.begin(.launch)
        wait("each window shows its own session") { first.testModel?.selection.session == SessionID(number: 1) && second.testModel?.selection.session == SessionID(number: 2) }
        seed.close()
        try offMain("restart with two windows") { try KoClient.stopServer(dir: dir) }
        wait("both clients rejoin") { first.testModel?.instance != nil && first.testModel?.instance != instance.description && second.testModel?.instance == first.testModel?.instance }
        wait("both windows keep their sessions") { first.testModel?.selection.session == SessionID(number: 1) && second.testModel?.selection.session == SessionID(number: 2) }
        XCTAssertEqual(first.testModel?.selection.session, SessionID(number: 1))
        XCTAssertEqual(second.testModel?.selection.session, SessionID(number: 2))
    }

    func testClosedSelectionAndHistoryAcrossRestart() throws {
        let dir = try serverWithWindows([1])
        let seed = try connect(dir) { _ in }
        _ = try seed.edit(try seed.model().newSession("other"))
        _ = try seed.edit(try seed.model().newSession("broken"))
        wait("sessions saved") { FileManager.default.fileExists(atPath: dir + "/sessions/session_3/layout.json") }
        seed.close()
        try offMain("stop the seed server") { try KoClient.stopServer(dir: dir) }
        wait("seed server stopped") { !serverHasListener(dir) }
        _ = try server(at: dir)
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let connection = Connection(host: .local)
        connection.testServerDir = dir
        connection.testEndpoint = .unix(dir + "/socket")
        let owner = privateOwner(host: .local, connection: connection, runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)), start: false)
        defer { owner.close(); connection.close() }
        owner.begin(.launch)
        let first = SessionID(number: 1), other = SessionID(number: 2), broken = SessionID(number: 3)
        wait("first session opened") { owner.testModel?.selection.session == first && owner.testModel?.layout.layout.closedSessions == [other, broken] }
        owner.perform(.switchSession(next: true))
        owner.perform(.switchWindow(next: true))
        wait("session switch settled") { owner.testNavigationIdle }
        XCTAssertEqual(owner.testModel?.selection.session, first)
        owner.perform(.selectSession(other))
        XCTAssertTrue(owner.openingSessions.contains(other))
        let request = owner.testNavigationRequest
        owner.perform(.selectSession(other))
        XCTAssertEqual(owner.testNavigationRequest, request)
        wait("direct selection opened the session") { owner.testModel?.selection.session == other && !owner.openingSessions.contains(other) }
        let instance = owner.testModel?.instance
        try offMain("restart the server") { try KoClient.stopServer(dir: dir) }
        wait("the current session opens after restart") { owner.testModel?.instance != instance && owner.testModel?.selection.session == other && owner.testModel?.layout.layout.closedSessions.contains(first) == true }
        XCTAssertEqual(owner.testHistory.target(.back)?.session, first)
        XCTAssertFalse(owner.canGo(.back))
        let space = try XCTUnwrap(owner.testModel).idSpace
        let peer = try connect(dir, hello: KoHello(selection: .init(idSpace: space, session: first)), panes: 2) { _ in }
        wait("history entry is available again") { owner.canGo(.back) }
        XCTAssertEqual(try peer.model().selection.session, first)
        owner.go(.back)
        wait("back selects the reopened session") { owner.testModel?.selection.session == first }
        try "invalid".write(toFile: dir + "/sessions/session_3/layout.json", atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: dir + "/sessions/session_3/layout.json")
        owner.perform(.selectSession(broken))
        XCTAssertTrue(owner.openingSessions.contains(broken))
        wait("failed opening settled") { !owner.openingSessions.contains(broken) }
        XCTAssertEqual(owner.testModel?.selection.session, first)
        let failure = try XCTUnwrap(owner.notices.testTransients.entries.first { $0.title == "Kido did not start broken" })
        XCTAssertEqual(failure.detail, "expected value at line 1 column 1.")
    }

    func testKeptSessionIsNamedInTheNextHello() throws {
        let dir = try serverWithWindows([1])
        let client = try connect(dir) { _ in }
        _ = try client.edit(try client.model().newSession("other"))
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let connection = Connection(host: .local)
        connection.testServerDir = dir
        connection.testEndpoint = .unix(dir + "/socket")
        let suite = "restore-" + UUID().uuidString
        let preferences = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { preferences.removePersistentDomain(forName: suite); connection.close() }
        let first = privateOwner(host: .local, connection: connection, runtime: runtime, start: false, preferences: preferences)
        defer { first.close() }
        first.begin(.launch)
        wait("first selection") { first.testModel?.selection.session == SessionID(number: 1) }
        first.perform(.selectSession(.init(number: 2)))
        wait("other selected") { first.testModel?.selection.session == SessionID(number: 2) }
        first.close()
        let savedSpace = try client.model().idSpace
        let data = try XCTUnwrap(preferences.dictionary(forKey: "lastSessions")?["unix:" + dir] as? Data)
        XCTAssertEqual(try JSONDecoder().decode(KoKeptSession.self, from: data), .init(idSpace: savedSpace, session: .init(number: 2)))
        wait("kept session saved") { FileManager.default.fileExists(atPath: dir + "/sessions/session_2/layout.json") }
        connection.close()
        try offMain("stop before the next app attachment") { try KoClient.stopServer(dir: dir) }
        wait("server stopped") { !serverHasListener(dir) }
        _ = try server(at: dir)
        let nextConnection = Connection(host: .local)
        nextConnection.testServerDir = dir
        nextConnection.testEndpoint = .unix(dir + "/socket")
        defer { nextConnection.close() }
        let next = privateOwner(host: .local, connection: nextConnection, runtime: runtime, start: false, preferences: preferences)
        defer { next.close() }
        next.begin(.launch)
        wait("the next hello selects the kept session") { next.testModel?.selection.session == SessionID(number: 2) }
        XCTAssertEqual(next.testModel?.layout.layout.closedSessions, [SessionID(number: 1)])
        XCTAssertEqual(next.testModel?.idSpace, savedSpace)
        next.close()
        nextConnection.close()
        let wrong = savedSpace.description == "00000000000000000000000000000000" ? "11111111111111111111111111111111" : "00000000000000000000000000000000"
        let stale = KoKeptSession(idSpace: try XCTUnwrap(IDSpace(wire: wrong)), session: .init(number: 1))
        preferences.set(["unix:" + dir: try JSONEncoder().encode(stale)], forKey: "lastSessions")
        let lastConnection = Connection(host: .local)
        lastConnection.testServerDir = dir
        lastConnection.testEndpoint = .unix(dir + "/socket")
        let last = privateOwner(host: .local, connection: lastConnection, runtime: runtime, start: false, preferences: preferences)
        defer { last.close(); lastConnection.close() }
        last.begin(.launch)
        wait("a stale kept selection is ignored") { last.testModel?.selection.session == SessionID(number: 2) }
        XCTAssertEqual(last.testModel?.layout.layout.closedSessions, [SessionID(number: 1)])
        let savedName = try XCTUnwrap(last.testModel?.layout.layout.sessionEntry(.init(number: 1))?.name)
        preferences.set(["unix:" + dir: try JSONEncoder().encode(KoKeptSession(idSpace: savedSpace, session: .init(number: 1)))], forKey: "lastSessions")
        try FileManager.default.moveItem(atPath: dir + "/sessions/session_1/layout.json", toPath: dir + "/sessions/session_1/layout.restoring")
        let failed = privateOwner(host: .local, connection: lastConnection, runtime: runtime, start: false, preferences: preferences)
        defer { failed.close() }
        failed.begin(.launch)
        wait("the failed hello reports its reason") { failed.notices.testTransients.entries.contains { $0.title == "Kido did not start " + savedName } }
        XCTAssertEqual(failed.notices.testTransients.entries.first { $0.title == "Kido did not start " + savedName }?.detail, "unfinished restore.")
    }
}
