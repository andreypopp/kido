import AppKit
import KidoPairing
import GhosttyKit
import KoClient
import KoClientKit
import PaneGeometry
import SidebarFeed
import XCTest
import KoModel
@testable import Kido

@MainActor private final class ReconnectClock {
    private var deadline: CheckedContinuation<Void, Never>?
    var waiting: Bool { deadline != nil }
    private(set) var elapsed = 0

    func wait() async {
        await withCheckedContinuation { deadline = $0 }
        elapsed += 1
    }

    func expire() {
        let pending = deadline
        deadline = nil
        pending?.resume()
    }
}

@MainActor final class WindowOwnerTests: KoTestCase {
    private func owner(_ dir: String, start: Bool = true) throws -> WindowOwner {
        let board = NSPasteboard(name: .init("ko-owner-" + UUID().uuidString))
        let owner = privateOwner(host: .local, runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)), start: false)
        owner.connection.testServerDir = dir
        addTeardownBlock { @MainActor in
            owner.close()
            board.releaseGlobally()
        }
        if start { owner.start() }
        return owner
    }

    func testRelayoutSelectionDoesNotAddHistoryInsideOneWindow() throws {
        let dir = try server()
        let pane = #"{"pane":{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}}"#
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"s","windows":[{"tree":{"split":"h","children":[\#(pane),\#(pane)]}}]}]}}"#, dir: dir)
        let owner = try owner(dir)
        wait("the panes are ready") { owner.testSession?.pane(PaneID(number: 2)) != nil }
        let session = try XCTUnwrap(owner.testSession)
        let client = try XCTUnwrap(owner.testClient)
        let before = owner.testHistory
        session.paneCommand(.float, PaneID(number: 2))
        wait("the float is selected") { owner.testModel?.selection.pane == PaneID(number: 2) && !session.editing() }
        XCTAssertEqual(owner.testHistory, before)
        session.paneCommand(.float, PaneID(number: 2))
        wait("the pane docks") { (try? client.model().layout.layout.windows.first?.panes.count) == 2 && !session.editing() }
        ownerCaughtUp(owner, client)
        XCTAssertEqual(owner.testHistory, before)
    }

    func testOptionDockRecordsOnlyTheReceivingOwnersArrival() throws {
        let dir = try server()
        let pane = #"{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}"#
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"s","windows":[{"tree":{"pane":\#(pane)}},{"tree":{"pane":\#(pane)}}],"floats":[{"pane":\#(pane),"x":2,"y":2,"cols":20,"rows":6}]}]}}"#, dir: dir)
        let source = try owner(dir)
        wait("the source connects") { source.testSession?.hostWindows.count == 1 }
        let receiver = try owner(dir)
        wait("the receiver connects") { receiver.testSession?.windows[WindowID(number: 1)] != nil }
        receiver.perform(.selectWindow(SessionID(number: 1), WindowID(number: 2)))
        wait("the destination is shown") { receiver.navigation.window == WindowID(number: 2) && receiver.testNavigationIdle }
        let session = try XCTUnwrap(source.testSession)
        session.selectPane(PaneID(number: 3))
        wait("the float press selection lands") { source.testModel?.selection.pane == PaneID(number: 3) && source.testNavigationIdle }
        let before = source.testHistory
        let previous = receiver.testHistory.current
        let stale = try XCTUnwrap(receiver.testModel)
        let destination = try XCTUnwrap(receiver.testSession?.windows[WindowID(number: 2)])
        session.dockFloat(.dock(.init(edge: .right, pane: PaneID(number: 3), target: PaneID(number: 2))), destination, nil)
        wait("the receiver selects the moved pane") { receiver.testModel?.selection.pane == PaneID(number: 3) && receiver.testNavigationIdle && !session.editing() }
        XCTAssertEqual(receiver.testHistory.target(.back), previous)
        XCTAssertEqual(receiver.testHistory.current?.pane, PaneID(number: 3))
        wait("the source keeps its shown window and repaired focus") { source.testModel?.selection.pane == PaneID(number: 1) && source.navigation.window == WindowID(number: 1) }
        XCTAssertEqual(source.testHistory.current?.pane, before.current?.pane)
        XCTAssertEqual(source.testHistory.target(.back)?.pane, before.target(.back)?.pane)
        XCTAssertNil(source.testHistory.target(.forward))
        receiver.testModel = stale
        guard case .float? = receiver.testModel?.layout.layout.locate(PaneID(number: 3))?.place else {
            return XCTFail("the receiver must still classify the moved pane as floating")
        }
        let sourceRequest = source.testNavigationRequest
        receiver.perform(.relayout(.init(session: SessionID(number: 1), window: WindowID(number: 2), pane: PaneID(number: 3))), cause: .automatic)
        XCTAssertNotNil(receiver.testNavigationRequest)
        XCTAssertEqual(source.testNavigationRequest, sourceRequest)
        wait("the arrival stays on the receiving client despite its stale float model") {
            receiver.testModel?.selection.pane == PaneID(number: 3) && receiver.testNavigationIdle
        }
    }

    func testDockPaneFromAnotherShownSessionRecordsOneArrival() throws {
        let dir = try server()
        let pane = #"{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}"#
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"source","windows":[{"tree":{"pane":\#(pane)}}],"floats":[{"pane":\#(pane),"x":2,"y":2,"cols":20,"rows":6}]},{"name":"shown","windows":[{"tree":{"pane":\#(pane)}}]}]}}"#, dir: dir)
        let owner = try owner(dir)
        wait("the float is ready") { owner.testSession?.hostWindows.count == 1 }
        owner.perform(.selectWindow(SessionID(number: 2), WindowID(number: 2)))
        wait("another session is shown") { owner.navigation.session == SessionID(number: 2) && owner.testNavigationIdle }
        let previous = owner.testHistory.current
        let session = try XCTUnwrap(owner.testSession)
        session.paneCommand(.float, PaneID(number: 2))
        wait("Dock Pane selects its destination") { owner.testModel?.selection.pane == PaneID(number: 2) && owner.testNavigationIdle && !session.editing() }
        XCTAssertEqual(owner.navigation.window, WindowID(number: 1))
        XCTAssertEqual(owner.testHistory.target(.back), previous)
        owner.navigateHistoryBack(nil)
        wait("Back returns directly to the other session") { owner.navigation.session == SessionID(number: 2) && owner.testNavigationIdle }
        XCTAssertEqual(owner.testHistory.target(.forward)?.pane, PaneID(number: 2))
    }

    func testRemoteFloatTitleUsesTheHostAndSessionWithoutAWindowName() throws {
        let dir = try server()
        let pane = #"{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}"#
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"work","windows":[{"name":"not in title","tree":{"pane":\#(pane)}}],"floats":[{"pane":\#(pane),"x":2,"y":2,"cols":20,"rows":6}]}]}}"#, dir: dir)
        let local = try owner(dir)
        wait("the float is ready") { local.testSession?.hostWindows.count == 1 }
        let id = PaneID(number: 2), session = SessionID(number: 1)
        let remote = privateOwner(host: .remote("example"), runtime: local.runtime, start: false)
        defer { remote.close() }
        remote.connection.testEndpoint = .unix(dir + "/socket")
        remote.start()
        wait("the remote float is ready") { remote.testSession?.hostWindows.count == 1 }
        let title = try XCTUnwrap(remote.projection.items[id]?.item.rowTitle)
        XCTAssertEqual(remote.testSession?.floatTitle(id, session), "\(title) — example / work")
    }

    func testPageUsesStatusTitleWithoutFixedTitle() throws {
        let dir = try server()
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"pages","windows":[{"tree":{"pane":{"new":{"command":{"type":"page","argv":["/bin/sleep","60"]}}}}}]}]}}"#, dir: dir)
        let owner = try owner(dir)
        wait("page ready") { owner.testSession?.retainedPanes.isEmpty == false }
        var model = try XCTUnwrap(owner.testClient).model()
        let id = try XCTUnwrap(model.panes.first?.id)
        model.panes[0].fixedTitle = nil
        model.panes[0].title = ""
        model.panes[0].label = "Page status title"
        model.panes[0].status = .init(kind: .host(.init(pane: .program(.init()))),
            programStatus: .init(records: [], serial: 1), since: 0, title: "Page status title")
        owner.testReceive(try XCTUnwrap(Snapshot(model: model, marks: model.runtimeMarks)))
        owner.testModel = model
        let pane = try XCTUnwrap(owner.testSession?.pane(id))
        guard case .page = pane.paneContent else { return XCTFail("Expected a page pane") }
        XCTAssertEqual(pane.pageTitle(), "Page status title")
    }

    func testFloatsOfAnotherSessionStayShownAndFocusDoesNotSwitchTheMainWindow() throws {
        let dir = try server()
        let pane = #"{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}"#
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"first","windows":[{"name":"one","tree":{"pane":\#(pane)}}]},{"name":"second","windows":[{"name":"two","tree":{"pane":\#(pane)}}],"floats":[{"pane":\#(pane),"x":2,"y":2,"cols":30,"rows":8}]},{"name":"unused","windows":[{"name":"cold","tree":{"pane":\#(pane)}}]}]}}"#, dir: dir)
        let owner = try owner(dir)
        wait("all server floats are shown") { owner.testSession?.hostWindows.count == 1 && owner.testBanner.isHidden }
        let session = try XCTUnwrap(owner.testSession)
        let main = try XCTUnwrap(session.windows.first { !$0.value.isHidden }?.key)
        XCTAssertEqual(owner.testModel?.layout.layout.windows.count, 3)
        XCTAssertEqual(session.windows.count, 1)
        let host = try XCTUnwrap(session.hostWindows.first)
        let id = try XCTUnwrap(host.content.pane)
        let paneView = try XCTUnwrap(session.pane(id))
        paneView.layoutSubtreeIfNeeded()
        XCTAssertTrue(host.isVisible)
        XCTAssertTrue(host.title.hasSuffix(" — second"))
        owner.testAttended = true
        XCTAssertTrue(owner.attendedPanes.contains(id))
        XCTAssertFalse(owner.attendedPanes.contains(PaneID(number: 2)))
        owner.testBanner.isHidden = false
        XCTAssertFalse(owner.attendedPanes.contains(id))
        owner.testBanner.isHidden = true
        host.testInput(true)
        (owner.window as? OwnerWindow)?.testInput(false)
        host.becameKey()
        wait("the float is selected") { owner.testModel?.selection.pane == id }
        XCTAssertEqual(session.windows.first { !$0.value.isHidden }?.key, main)
        let tiled = try XCTUnwrap(session.pane(PaneID(number: 1)))
        owner.perform(.jump(.init(session: SessionID(number: 1), window: main, pane: tiled.pane)))
        wait("the tiled route selects its target") { owner.testModel?.selection.pane == tiled.pane }
        XCTAssertEqual(session.windows.first { !$0.value.isHidden }?.key, main)
        XCTAssertTrue(session.windows[main]?.activePane === tiled)
        XCTAssertTrue(PaneView.owner(owner.window.firstResponder) === tiled)
        host.becameKey()
        wait("the float is selected again") { owner.testModel?.selection.pane == id }
        XCTAssertTrue(host.isInputWindow)
        owner.showWindow(main)
        owner.paneCommand(.float, id)
        wait("Dock Pane shows its window and docks") { owner.testModel?.layout.layout.locate(id)?.session.floats.isEmpty == true }
        XCTAssertNotEqual(session.windows.first { !$0.value.isHidden }?.key, main)
        XCTAssertTrue(session.pane(id)?.window === owner.window)
        owner.showWindow(WindowID(number: 3))
        XCTAssertFalse(try XCTUnwrap(session.windows[WindowID(number: 3)]).isHidden)
    }

    func testTheFirstOwnerTransfersItsFloatWindowsToTheNextOwner() throws {
        let dir = try server()
        let pane = #"{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}"#
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"s","windows":[{"name":"w","tree":{"pane":\#(pane)}}],"floats":[{"pane":\#(pane),"x":2,"y":2,"cols":30,"rows":8}]}]}}"#, dir: dir)
        let first = try owner(dir)
        wait("the first owner is ready") { first.testBanner.isHidden && first.testSession?.hostWindows.count == 1 }
        let second = WindowOwner(connection: first.connection, runtime: first.runtime)
        first.onClose = {}
        second.onClose = { first.connection.close() }
        addTeardownBlock { @MainActor in second.close() }
        let owners = [first, second]
        for owner in owners { owner.reconcileFloats = { [weak first, weak second] in WindowOwner.reconcileFloats([first, second].compactMap { $0 }) } }
        second.start()
        wait("the second owner is ready without duplicate floats") { second.testBanner.isHidden && second.floatOwner === first }
        XCTAssertEqual(second.testSession?.hostWindows.count, 0)
        let host = try XCTUnwrap(first.testSession?.hostWindows.first)
        let frame = host.frame
        let id = try XCTUnwrap(host.content.pane)
        first.close()
        wait("the second owner adopts the existing native window") { second.testSession?.hostWindows.first === host }
        XCTAssertEqual(host.frame, frame)
        XCTAssertTrue(host.delegate === second)
        let client = try connect(dir, panes: 2) { _ in }
        second.close()
        XCTAssertTrue(try client.model().layout.layout.openSessions.first?.floats.contains { $0.pane == id } == true)
    }

    func testUnattachedPaneUsesItsSurfaceScale() throws {
        let board = NSPasteboard(name: .init("ko-scale-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let pane = try XCTUnwrap(PaneView(runtime: runtime, pane: PaneID(number: 1), font: 14, scale: 1))
        defer { pane.dispose() }
        XCTAssertNil(pane.window)
        let pixels = ghostty_surface_size(try XCTUnwrap(pane.surface))
        XCTAssertGreaterThan(pixels.cell_width_px, 0)
        XCTAssertGreaterThan(pixels.cell_height_px, 0)
        XCTAssertEqual(pane.cell, CGSize(width: Int(pixels.cell_width_px), height: Int(pixels.cell_height_px)))
    }

    func testReconnectKeepsFloatFramesButAFreshOwnerUsesTheLayout() throws {
        let dir = try server()
        let pane = #"{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}"#
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"s","windows":[{"name":"w","tree":{"pane":\#(pane)}}],"floats":[{"pane":\#(pane),"x":2,"y":2,"cols":30,"rows":8}]}]}}"#, dir: dir)
        let first = try owner(dir)
        wait("the first owner is ready") { first.testBanner.isHidden && first.testSession?.hostWindows.count == 1 }
        let host = try XCTUnwrap(first.testSession?.hostWindows.first)
        let id = try XCTUnwrap(host.content.pane)
        let view = try XCTUnwrap(first.testSession?.pane(id))
        wait("the float has attached and its geometry has settled") {
            view.koView != nil && view.visualReady && first.testSession?.windows.values.contains { !$0.isHidden && $0.visualGeometryReady } == true
        }
        let frame = host.frame.offsetBy(dx: -60, dy: -30)
        host.position = .local(frame: frame.insetBy(dx: FloatWindow.margin, dy: FloatWindow.margin), sent: CellPoint(x: 2, y: 2))
        host.setFrame(frame, display: false)
        first.refused("Reconnect test")
        XCTAssertTrue(host.content.isHidden)
        first.connection.start()
        wait("the same native host is adopted after reconnect") { first.testBanner.isHidden && first.testSession?.hostWindows.first === host }
        wait("the reconnected float has attached and its geometry has settled") {
            guard let reconnected = first.testSession?.pane(id) else { return false }
            return reconnected.koView != nil && reconnected.visualReady && !host.content.isHidden && first.testSession?.windows.values.contains { !$0.isHidden && $0.visualGeometryReady } == true
        }
        XCTAssertEqual(host.frame.origin, frame.origin)
        let reconnectedSize = host.frame.size
        first.close()
        let fresh = try owner(dir)
        wait("the fresh owner is ready") { fresh.testBanner.isHidden && fresh.testSession?.hostWindows.count == 1 }
        let replacement = try XCTUnwrap(fresh.testSession?.hostWindows.first)
        let freshView = try XCTUnwrap(fresh.testSession?.pane(id))
        wait("the fresh float has attached and its geometry has settled") {
            freshView.koView != nil && freshView.visualReady && fresh.testSession?.windows.values.contains { !$0.isHidden && $0.visualGeometryReady } == true
        }
        XCTAssertEqual(reconnectedSize, replacement.frame.size)
        XCTAssertFalse(replacement === host)
        XCTAssertEqual(replacement.position, .layout)
        XCTAssertNotEqual(replacement.frame, frame)
    }

    func testTLSProbeFailuresAndTerminalEventsNeverStartAServer() async throws {
        let local = try server()
        let root = URL(fileURLWithPath: try stateDir()).appendingPathComponent("identities")
        let store = IdentityStore(root: root)
        let host = try ServerName("ko.example.com")
        try store.commit(store.create(), for: host, name: PairingName("Test Server"))
        let board = NSPasteboard(name: .init("tls-failures-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        for code in [KO_ERR_IDENTITY, KO_ERR_TLS, KO_ERR_NO_SERVER] {
            let owner = privateOwner(host: .tls(host), identities: store, probeTLS: { _, within in
                XCTAssertEqual(within, 20)
                return .unreachable(code: code, detail: "test failure")
            }, runtime: runtime, start: false)
            defer { owner.close() }
            owner.start()
            await owner.connection.testTask?.value
            if code == KO_ERR_NO_SERVER {
                XCTAssertNil(owner.preparedAlert)
                XCTAssertEqual(owner.testBanner.testText.title, "Kido could not reach ko.example.com")
                owner.testReceive(.failed(code: KO_ERR_NO_SERVER, message: "down"), client: try KoClient(endpoint: .unix(local + "/socket")) { _ in })
                XCTAssertEqual(owner.testBanner.testText.title, "Disconnected from ko.example.com")
                XCTAssertNotNil(owner.testClient)
            } else {
                let alert = try XCTUnwrap(owner.preparedAlert?.alert)
                XCTAssertEqual(alert.buttons.map(\.title), code == KO_ERR_IDENTITY ? ["Pair Again", "Close"] : ["Close"])
                XCTAssertFalse(owner.canNavigate)
                XCTAssertNil(owner.testClient)
                if code == KO_ERR_IDENTITY {
                    owner.respondToAlert(.alertFirstButtonReturn)
                    XCTAssertEqual(owner.testBanner.testText.title, "ko.example.com does not accept this Mac's certificate")
                    XCTAssertEqual(owner.testBanner.testText.button, "Reconnect")
                }
            }
        }
        let owner = privateOwner(host: .tls(host), identities: store, runtime: runtime, start: false)
        defer { owner.close() }
        owner.testReceive(.failed(code: KO_ERR_TLS, message: "expired"), client: try KoClient(endpoint: .unix(local + "/socket")) { _ in })
        XCTAssertNil(owner.preparedAlert, "an attachment failure cannot change shared transport state")
        owner.connection.testDirectoryEvent(.failed(code: KO_ERR_TLS, message: "expired"), generation: owner.connection.generation)
        XCTAssertEqual(owner.preparedAlert?.alert.messageText, "ko.example.com's certificate is not valid: expired")
        XCTAssertNil(owner.testClient)
    }

    func testTLSNameDoesNotChangeWithIdentity() async throws {
        let root = URL(fileURLWithPath: try stateDir()).appendingPathComponent("identities")
        let store = IdentityStore(root: root)
        let host = try ServerName("ko.example.com")
        let identity = try store.create()
        try store.commit(identity, for: host, name: PairingName("First VM"))
        let board = NSPasteboard(name: .init("tls-title-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let owner = privateOwner(host: .tls(host), identities: store,
                                probeTLS: { _, _ in .unreachable(code: KO_ERR_NO_SERVER, detail: "offline") }, runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)), start: false)
        defer { owner.close() }
        owner.start()
        await owner.connection.testTask?.value
        XCTAssertEqual(owner.window.title, host.value)
        try store.commit(identity, for: host, name: PairingName("Second VM"))
        XCTAssertNil(owner.sidebar.sessionTitle.hostLabel)
        owner.start()
        await owner.connection.testTask?.value
        XCTAssertEqual(owner.window.title, host.value)
        XCTAssertNil(owner.sidebar.sessionTitle.hostLabel)
    }

    func testTLSProbeResultAfterCloseIsIgnored() async throws {
        let root = URL(fileURLWithPath: try stateDir()).appendingPathComponent("identities")
        let store = IdentityStore(root: root)
        let host = try ServerName("ko.example.com")
        try store.commit(store.create(), for: host, name: PairingName("Test Server"))
        let board = NSPasteboard(name: .init("tls-stale-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let started = expectation(description: "Probe started")
        let stream = AsyncStream<KoClient.Probe>.makeStream()
        let owner = privateOwner(host: .tls(host), identities: store, probeTLS: { _, _ in
            await Task.detached {
                started.fulfill()
                for await result in stream.stream { return result }
                return KoClient.Probe.unreachable(code: KO_ERR_CLOSED, detail: "closed")
            }.value
        }, runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)), start: false)
        defer { owner.close() }
        owner.start()
        let connection = owner.connection.testTask
        await fulfillment(of: [started], timeout: 5)
        owner.close()
        stream.continuation.yield(.unreachable(code: KO_ERR_TLS, detail: "late"))
        stream.continuation.finish()
        await connection?.value
        XCTAssertFalse(owner.alive)
        XCTAssertNil(owner.preparedAlert)
        XCTAssertNil(owner.testClient)
    }

    func testClosingSavesAPendingMoveAndAFailedFullscreenEntry() throws {
        let name = "WindowOwnerFrameTests-" + UUID().uuidString
        let preferences = try XCTUnwrap(UserDefaults(suiteName: name))
        defer { preferences.removePersistentDomain(forName: name) }
        let board = NSPasteboard(name: .init("ko-owner-frame-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let dir = try stateDir()
        let frames = WindowFrames(preferences: preferences)
        for failedFullscreen in [false, true] {
            let owner = privateOwner(host: .local, runtime: runtime, start: false, preferences: preferences)
            owner.connection.testServerDir = dir
            let moved = CGRect(x: 100, y: 150, width: 950, height: 650)
            owner.window.setFrame(moved, display: false)
            let notification = Notification(name: NSWindow.didMoveNotification, object: owner.window)
            if failedFullscreen {
                owner.windowWillEnterFullScreen(notification)
                owner.windowDidFailToEnterFullScreen(owner.window)
                owner.window.setFrame(CGRect(x: 140, y: 170, width: 950, height: 650), display: false)
            }
            owner.windowDidMove(notification)
            let expected = owner.window.frame
            owner.close()
            XCTAssertEqual(frames.frame(), expected)
        }
    }

    func testOSC8LinksOpenOnlyPermittedLocalURLs() throws {
        let board = NSPasteboard(name: .init("ko-links-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        var opened: [URL] = []
        let owner = privateOwner(host: .local, runtime: runtime, start: false, openBrowser: { opened.append($0) })
        owner.connection.testServerDir = try stateDir()
        defer { owner.close() }
        owner.start()
        wait("the pane") { owner.testSession?.windows.values.first?.displayedPanes.first != nil }
        let pane = try XCTUnwrap(owner.testSession?.windows.values.first?.displayedPanes.first)
        var hostname = [CChar](repeating: 0, count: Int(MAXHOSTNAMELEN))
        XCTAssertEqual(gethostname(&hostname, hostname.count), 0)
        let urls = ["https://example.com/path", "http://example.com", "file:///tmp/link", "file://localhost/tmp/link", "file://\(String(cString: hostname))/tmp/link", "ftp://example.com/file", "file://not-this-host.invalid/tmp/link", "file:relative", "file://user@localhost/tmp/a", "file://localhost:12/tmp/a"]
        for text in urls {
            var target = ghostty_target_s()
            target.tag = GHOSTTY_TARGET_SURFACE
            target.target.surface = pane.surface
            let handled = text.withCString { bytes in
                var action = ghostty_action_s()
                action.tag = GHOSTTY_ACTION_OPEN_URL
                action.action.open_url.kind = GHOSTTY_ACTION_OPEN_URL_KIND_OSC8
                action.action.open_url.url = bytes
                action.action.open_url.len = UInt(text.utf8.count)
                return GhosttyRuntime.action(runtime.app, target, action)
            }
            XCTAssertTrue(handled)
        }
        var delivered = false
        DispatchQueue.main.async { delivered = true }
        wait("the link actions") { delivered }
        XCTAssertEqual(opened, urls.prefix(5).compactMap(URL.init(string:)))
        opened = []
        let remote = privateOwner(host: .remote("example"), runtime: runtime, start: false, openBrowser: { opened.append($0) })
        defer { remote.close() }
        urls.forEach { remote.openLink($0) }
        XCTAssertEqual(opened, urls.prefix(2).compactMap(URL.init(string:)))
    }

    private func names(_ owner: WindowOwner) -> [String] { owner.snapshot?.sessions.map(\.name) ?? [] }

    func testTheOwnerStartsTheServerCreatesTheFirstSessionAndThenShowsTheLayoutOfTheServer() throws {
        let dir = try stateDir()
        let owner = try owner(dir)
        wait("the first session") { self.names(owner) == ["session"] && owner.testBanner.isHidden }
        XCTAssertNotNil(owner.snapshot)
        XCTAssertTrue(owner.canNavigate)
        _ = try XCTUnwrap(owner.testClient).edit(.renameSession(.init(name: "main", session: SessionID(number: 1))))
        wait("the server's changed layout") { self.names(owner) == ["main"] }
        XCTAssertTrue(owner.window.title.hasPrefix("main — "))
        XCTAssertEqual(owner.sidebar.tabs.entries.map(\.id), owner.navigation.windows.map(\.id))
    }

    func testDirectoryCoalescesNoServerAndRejectsStaleEvents() async throws {
        let root = try stateDir()
        let file = root + "/file"
        FileManager.default.createFile(atPath: file, contents: Data())
        let connection = Connection(host: .local)
        connection.testServerDir = file + "/server"
        defer { connection.close() }
        let token = connection.generation
        connection.testDirectoryEvent(.failed(code: KO_ERR_NO_SERVER, message: "down"), generation: token)
        await connection.testTask?.value
        if case .down = connection.state {} else { XCTFail("the start must fail") }
        let current = connection.generation
        connection.testDirectoryEvent(.failed(code: KO_ERR_NO_SERVER, message: "down"), generation: current)
        if case .down = connection.state {} else { XCTFail("the failed attempt must not repeat") }
        connection.testDirectoryEvent(.welcome(client: "directory", fresh: true), generation: current)
        connection.testDirectoryEvent(.failed(code: KO_ERR_NO_SERVER, message: "down"), generation: current)
        if case .connecting(.start) = connection.state {} else { XCTFail("a directory welcome permits another attempt") }
        await connection.testTask?.value
        connection.start()
        let task = connection.testTask
        connection.testDirectoryEvent(.failed(code: KO_ERR_NO_SERVER, message: "down"), generation: token)
        if case .connecting(.connect) = connection.state {} else { XCTFail("stale events must not start a server") }
        connection.close()
        await task?.value
    }

    func testDeletingTheShownSessionClosesOnlyAnAdditionalWindow() throws {
        let dir = try server()
        let pane = #"{"pane":{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}}"#
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"first","windows":[{"name":"w","tree":\#(pane)}]},{"name":"second","windows":[{"name":"w","tree":\#(pane)}]},{"name":"third","windows":[{"name":"w","tree":\#(pane)}]}]}}"#, dir: dir)
        let board = NSPasteboard(name: .init("session-close-" + UUID().uuidString))
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        defer {
            app.owners.forEach { $0.close() }
            board.releaseGlobally()
        }
        let first = try XCTUnwrap(app.open(.local, start: false))
        first.connection.testServerDir = dir
        first.start()
        let firstID = SessionID(number: 1), secondID = SessionID(number: 2), thirdID = SessionID(number: 3)
        wait("first session is shown") { first.testBanner.isHidden && first.navigation.session == firstID }
        let second = try XCTUnwrap(app.open(.local, initialTarget: .init(instance: try XCTUnwrap(first.snapshot).serverInstance, session: secondID)))
        wait("second session is shown") { second.testBanner.isHidden && second.navigation.session == secondID }
        try run(["api", "-X", "DELETE", "/sessions/\(firstID)"], dir: dir)
        wait("the deleted session's window closes") { !first.alive }
        XCTAssertTrue(second.alive)
        XCTAssertEqual(second.navigation.session, secondID)
        XCTAssertEqual(app.owners.count, 1)
        try run(["api", "-X", "DELETE", "/sessions/\(secondID)"], dir: dir)
        wait("the only window shows the remaining session") { second.navigation.session == thirdID }
        XCTAssertTrue(second.alive)
        XCTAssertEqual(app.owners.count, 1)
    }

    func testRestartRedialsBothWindowsOnOneConnection() throws {
        let dir = try server()
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"before","windows":[{"name":"w","tree":{"pane":{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}}}]}]}}"#, dir: dir)
        let board = NSPasteboard(name: .init("shared-restart-" + UUID().uuidString))
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        defer {
            app.owners.forEach { $0.close() }
            board.releaseGlobally()
        }
        let first = try XCTUnwrap(app.open(.local, start: false))
        first.connection.testServerDir = dir
        first.start()
        wait("first restart attachment") { first.testBanner.isHidden }
        let client = try XCTUnwrap(first.testClient)
        _ = try client.edit(try client.model().newSession("other"))
        wait("second restart session") { first.connection.model?.layout.layout.openSessions.count == 2 }
        let second = try XCTUnwrap(app.open(.local, initialTarget: .init(instance: try XCTUnwrap(first.snapshot).serverInstance, session: SessionID(number: 2))))
        wait("both windows receive the first server") { self.names(first) == ["before", "other"] && self.names(second) == ["before", "other"] }
        let clients = (try XCTUnwrap(first.testClient), try XCTUnwrap(second.testClient))
        let sessions = [try XCTUnwrap(first.navigation.session), try XCTUnwrap(second.navigation.session)]
        wait("both shown sessions saved") {
            sessions.allSatisfy { FileManager.default.fileExists(atPath: dir + "/sessions/\($0)/layout.json") }
        }
        let instance = first.snapshot?.serverInstance
        first.restartServer()
        wait("both windows receive the new server") {
            first.testBanner.isHidden && second.testBanner.isHidden
                && first.snapshot?.serverInstance != instance && second.snapshot?.serverInstance == first.snapshot?.serverInstance
        }
        XCTAssertFalse(first.testClient === clients.0)
        XCTAssertFalse(second.testClient === clients.1)
        XCTAssertTrue(first.alive && second.alive)
        XCTAssertTrue(first.connection === second.connection)
        XCTAssertEqual(self.names(first), self.names(second))
    }

    func testClosingAnOwnerBeforeItsLaunchTaskRunsDoesNotStartAServer() async throws {
        let dir = try stateDir()
        let owner = try owner(dir)
        owner.close()
        await Task.yield()
        await KoServer.finishLaunches(dir: dir)
        XCTAssertFalse(FileManager.default.fileExists(atPath: dir + "/socket"))
    }

    func testAServerThatCannotStartShowsTheStartBanner() throws {
        let dir = try stateDir()
        let file = dir + "/file"
        FileManager.default.createFile(atPath: file, contents: Data())
        let owner = try owner(file + "/server")
        wait("the failure") { owner.testBanner.testText.title == "Kido could not start the ko server" }
        XCTAssertEqual(owner.testBanner.testText.button, "Start")
        XCTAssertFalse(owner.testBanner.testText.detail.isEmpty)
        XCTAssertFalse(owner.canNavigate)
    }

    func testARestartedServerIsAFreshWelcomeAndTheOwnerShowsItsNewLayout() throws {
        let dir = try stateDir()
        try FileManager.default.createDirectory(atPath: dir + "/.config/ko", withIntermediateDirectories: true)
        try "server:\n  persist: false\n".write(toFile: dir + "/.config/ko/config.yaml", atomically: true, encoding: .utf8)
        _ = try server(at: dir)
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"before","windows":[{"name":"w","tree":{"pane":{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}}}]}]}}"#, dir: dir)
        let owner = try owner(dir)
        wait("the first layout") { self.names(owner) == ["before"] }
        let idSpace = try XCTUnwrap(owner.testModel).idSpace
        let client = try XCTUnwrap(owner.testClient)
        owner.testEditor { edit in
            var done = try client.edit(edit)
            if case .addSession(let session) = edit, session.name == "held" {
                done.snapshot.revision = 99
            }
            return done
        }
        owner.createSession("held")
        wait("an edit held for a revision that the old server never reaches") { self.names(owner) == ["before", "held"] }
        XCTAssertTrue(owner.testEditing)

        try run(["kill-server"], dir: dir)
        wait("the owner starts a replacement server and its first session") {
            FileManager.default.fileExists(atPath: dir + "/socket") && self.names(owner) == ["session"] && !owner.testEditing
        }
        XCTAssertNotEqual(owner.testModel?.idSpace, idSpace)
        _ = try XCTUnwrap(owner.testClient).edit(.renameSession(.init(name: "after", session: SessionID(number: 1))))
        wait("the layout of the new server") { self.names(owner) == ["after"] }
        XCTAssertTrue(owner.window.title.hasPrefix("after — "))
        XCTAssertFalse(owner.testEditing, "the fresh welcome ended the hold")
    }

    func testAFailedRestartShowsStartForAManualRetry() throws {
        let dir = try stateDir()
        let owner = try owner(dir)
        wait("the first session") { self.names(owner) == ["session"] && owner.testBanner.isHidden }
        let file = dir + "/file"
        FileManager.default.createFile(atPath: file, contents: Data())
        owner.connection.testServerDir = file + "/server"
        try run(["kill-server"], dir: dir)
        wait("the failed restart") { owner.testBanner.testText.title == "Could not start the ko server" }
        XCTAssertEqual(owner.testBanner.testText.button, "Start")
        XCTAssertFalse(owner.testBanner.testText.detail.isEmpty)
        owner.connection.testServerDir = dir
        owner.start()
        wait("the manual restart") { self.names(owner) == ["session"] && owner.testBanner.isHidden }
    }

    func testNavigationIgnoresUnsolicitedAndCancelledAnswers() throws {
        let dir = try server()
        let owner = try owner(dir)
        wait("the initial selection") { owner.testModel?.selection.pane != nil && owner.testNavigationIdle }
        let model = try XCTUnwrap(owner.testModel)
        let session = try XCTUnwrap(model.selection.session)
        let window = try XCTUnwrap(model.selection.window)
        let pane = try XCTUnwrap(model.selection.pane)
        owner.perform(.selectWindow(session, window))
        let a = try XCTUnwrap(owner.testNavigationRequest)
        owner.perform(.releaseSideFocus)
        owner.perform(.selectWindow(session, window))
        let b = try XCTUnwrap(owner.testNavigationRequest)
        XCTAssertNotEqual(a, b)
        owner.testReceive(.selected(request: nil, session: session, window: window, pane: pane, error: nil))
        XCTAssertFalse(owner.testNavigationIdle)
        owner.testReceive(.selected(request: a, session: session, window: window, pane: pane, error: nil))
        XCTAssertFalse(owner.testNavigationIdle)
        owner.testReceive(.selected(request: b, session: session, window: window, pane: pane, error: nil))
        XCTAssertTrue(owner.testNavigationIdle)
    }

    func testNavigationSelectsAndSwitchesThroughTheCore() throws {
        let dir = try server()
        let sleep = #"{"pane":{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}}"#
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"one","windows":[{"name":"a","tree":\#(sleep)},{"name":"b","tree":\#(sleep)},{"name":"c","tree":\#(sleep)}]},{"name":"two","windows":[{"name":"solo","tree":\#(sleep)}]}]}}"#, dir: dir)
        let owner = try owner(dir)
        wait("the windows of the first session") { owner.navigation.windows.map(\.name) == ["a", "b", "c"] }
        XCTAssertEqual(owner.navigation.window, WindowID(number: 1))

        owner.perform(.selectWindow(SessionID(number: 1), WindowID(number: 2)))
        wait("window b") { owner.navigation.window == WindowID(number: 2) }
        owner.perform(.switchWindow(next: true))
        wait("the next tab in the same session") { owner.testNavigationIdle && owner.navigation.window == WindowID(number: 3) }
        XCTAssertEqual(owner.navigation.session, SessionID(number: 1))
        owner.perform(.switchWindow(next: true))
        wait("wrap to the first tab, not another session") { owner.testNavigationIdle && owner.navigation.window == WindowID(number: 1) }
        owner.perform(.switchWindow(next: false))
        wait("wrap back to the last tab") { owner.testNavigationIdle && owner.navigation.window == WindowID(number: 3) }
        XCTAssertEqual(owner.navigation.session, SessionID(number: 1))
        owner.perform(.selectWindow(SessionID(number: 1), WindowID(number: 1)))
        wait("first tab before queued presses") { owner.testNavigationIdle && owner.navigation.window == WindowID(number: 1) }
        owner.perform(.switchWindow(next: true))
        owner.perform(.switchWindow(next: true))
        wait("queued presses each advance a tab") { owner.testNavigationIdle && owner.navigation.window == WindowID(number: 3) }
        XCTAssertEqual(owner.navigation.session, SessionID(number: 1))
        owner.perform(.switchSession(next: true))
        wait("the second session") { owner.testNavigationIdle && owner.navigation.session == SessionID(number: 2) }
        let singleton = owner.navigation.window
        for next in [true, false] {
            owner.perform(.switchWindow(next: next))
            XCTAssertTrue(owner.testNavigationIdle)
            XCTAssertNil(owner.testNavigationRequest)
            XCTAssertEqual(owner.navigation.window, singleton)
            XCTAssertEqual(owner.navigation.session, SessionID(number: 2))
        }
        owner.perform(.selectSession(SessionID(number: 1)))
        wait("the first session") { owner.navigation.session == SessionID(number: 1) }
    }

    func testRuntimeShutdownMenuAndPalette() throws {
        let dir = try stateDir()
        try FileManager.default.createDirectory(atPath: dir + "/.config/ko", withIntermediateDirectories: true)
        try "runtimes:\n  deb: {command: {}}\n".write(toFile: dir + "/.config/ko/config.yaml", atomically: true, encoding: .utf8)
        _ = try server(at: dir, environment: ["KO_RUNTIME_COMMAND_KIND": "1"])
        let owner = try owner(dir)
        wait("the runtime model") { owner.canNavigate && owner.runtimes.count == 1 }
        XCTAssertFalse(owner.canShutDownRuntime(.init(name: "deb", source: .config)))
        let delegate = AppDelegate()
        let runtimeMenu = NSMenu()
        owner.testRuntimes = ([
            KoSchema.ClientRuntime(kind: .command, name: "down", source: .config, state: .down),
            KoSchema.ClientRuntime(kind: .command, name: "starting", source: .config, state: .starting),
            KoSchema.ClientRuntime(kind: .command, name: "up", source: .config, state: .up),
            KoSchema.ClientRuntime(kind: .command, name: "failed", source: .config, state: .failed(.init(message: "failed"))),
        ], nil)
        delegate.updateRuntimesMenu(runtimeMenu, owner: owner)
        XCTAssertEqual(runtimeMenu.items.map(\.isEnabled), [false, true, true, false])
        owner.testRuntimes = nil
        let dead = try createPane(#"{"runtime":"deb","close":"keep","command":{"type":"argv","argv":["/usr/bin/true"]}}"#, dir: dir)
        let deadID = try XCTUnwrap(PaneID(ko: dead))
        wait("the dead runtime pane") { owner.testModel?.pane(deadID)?.dead != nil }
        let pane = try createPane(#"{"runtime":"deb","command":{"type":"argv","argv":["/bin/sleep","60"]}}"#, dir: dir)
        wait("the starting runtime") { owner.canShutDownRuntime(.init(name: "deb", source: .config)) && owner.runtimePaneCount(.init(name: "deb", source: .config)) == 1 }
        let menu = NSMenuItem(title: "Shut Down", action: nil, keyEquivalent: "")
        menu.representedObject = RuntimeMark.known(try XCTUnwrap(owner.runtimes.first), routed: false)
        owner.shutDownRuntimeItem(menu)
        let pending = try XCTUnwrap(owner.preparedAlert)
        XCTAssertEqual(pending.alert.messageText, "Shut down “deb”?")
        XCTAssertEqual(pending.alert.informativeText, "1 pane runs in this runtime. Shutting it down ends the pane.")
        XCTAssertTrue(try output(["api", "/panes"], dir: dir).contains(pane))
        owner.respondToAlert(.alertFirstButtonReturn)
        wait("the runtime stopped") { owner.runtimes.first?.state == .down && owner.runtimePaneCount(.init(name: "deb", source: .config)) == 0 }
        XCTAssertFalse(owner.canShutDownRuntime(.init(name: "deb", source: .config)))
        _ = try createPane(#"{"runtime":"deb","command":{"type":"argv","argv":["/bin/sleep","60"]}}"#, dir: dir)
        wait("the runtime starts again") { owner.canShutDownRuntime(.init(name: "deb", source: .config)) && owner.runtimePaneCount(.init(name: "deb", source: .config)) == 1 }
        let row = try XCTUnwrap(PaletteEntry.runtimeStep(owner.runtimes.first.map { RuntimeMark.known($0, routed: false) }, owner: owner, responder: nil).first { $0.id == .runtimeDown })
        if case .run(let run) = row.operation { run() } else { XCTFail("Not an action") }
        let sheet = try XCTUnwrap(owner.preparedAlert)
        XCTAssertEqual(sheet.alert.buttons.first?.title, "Shut Down")
        owner.respondToAlert(.alertFirstButtonReturn)
        wait("the palette stops the runtime") { owner.runtimes.first?.state == .down && owner.runtimePaneCount(.init(name: "deb", source: .config)) == 0 }
        let empty = try createPane(#"{"runtime":"deb","command":{"type":"argv","argv":["/bin/sleep","60"]}}"#, dir: dir)
        wait("the runtime is up") { owner.runtimes.first?.state == .up }
        try run(["api", "-X", "DELETE", "/panes/" + empty], dir: dir)
        wait("no runtime panes") { owner.runtimePaneCount(.init(name: "deb", source: .config)) == 0 }
        owner.shutDownRuntime(.init(name: "deb", source: .config))
        XCTAssertNil(owner.preparedAlert)
        wait("the empty runtime stopped") { owner.runtimes.first?.state == .down }
    }

    func testRuntimeConfirmationDoesNotStopAReplacementServer() throws {
        enum Command { case runtime, pane }
        for command in [Command.runtime, .pane] {
            let dir = try stateDir()
            try FileManager.default.createDirectory(atPath: dir + "/.config/ko", withIntermediateDirectories: true)
            try "server:\n  persist: false\nruntimes:\n  deb: {command: {}}\n".write(toFile: dir + "/.config/ko/config.yaml", atomically: true, encoding: .utf8)
            _ = try server(at: dir, environment: ["KO_RUNTIME_COMMAND_KIND": "1"])
            let owner = try owner(dir)
            wait("connected with the first session") { self.names(owner) == ["session"] }
            let pane = try createPane(#"{"runtime":"deb","command":{"type":"shell","command":"printf '\\033]133;C\\007'; exec /bin/sleep 60"}}"#, dir: dir)
            let paneID = try XCTUnwrap(PaneID(ko: pane))
            wait("the running runtime pane") { owner.runtimes.first?.state == .up && owner.testModel?.pane(paneID)?.mark == .running }
            let instance = try XCTUnwrap(owner.snapshot?.serverInstance)
            switch command {
            case .runtime: owner.shutDownRuntime(.init(name: "deb", source: .config))
            case .pane: owner.confirmClose(.pane(paneID), name: "old pane")
            }
            XCTAssertNotNil(owner.preparedAlert)
            let environment = ["HOME": dir, "PATH": "/usr/bin:/bin"]
            XCTAssertEqual(try runTool(tools.ko, ["kill-server", "--server", dir], env: environment).status, 0)
            let replacementServer = try ko(["server"], dir: dir, environment: ["KO_RUNTIME_COMMAND_KIND": "1"])
            addTeardownBlock {
                if replacementServer.isRunning { replacementServer.terminate() }
                replacementServer.waitUntilExit()
            }
            let deadline = Date(timeIntervalSinceNow: 5)
            while try runTool(tools.ko, ["api", "--server", dir, "/version"], env: environment).status != 0 {
                guard Date() < deadline else { return XCTFail("The replacement server did not start") }
            }
            wait("the replacement welcome") { owner.canNavigate && owner.snapshot?.serverInstance != instance && self.names(owner) == ["session"] }
            let replacement = try createPane(#"{"runtime":"deb","command":{"type":"argv","argv":["/bin/sleep","60"]}}"#, dir: dir)
            let replacementID = try XCTUnwrap(PaneID(ko: replacement))
            XCTAssertEqual(replacementID, paneID)
            wait("the replacement runtime") { owner.runtimes.first?.state == .up && owner.testModel?.pane(replacementID)?.dead == nil }
            owner.respondToAlert(.alertFirstButtonReturn)
            let quiet = expectation(description: "the replacement stays up")
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { quiet.fulfill() }
            wait(for: [quiet], timeout: 2)
            XCTAssertEqual(owner.runtimes.first?.state, .up)
            XCTAssertNotNil(owner.testModel?.pane(replacementID))
            XCTAssertNil(owner.testModel?.pane(replacementID)?.dead)
        }
    }

    func testConfirmedBusyPaneCloseDeletesPane() throws {
        let dir = try server()
        let owner = try owner(dir)
        wait("the initial session") { owner.canNavigate }
        let pane = try createPane(#"{"command":{"type":"shell","command":"printf '\\033]133;C\\007'; exec /bin/sleep 60"}}"#, dir: dir)
        let id = try XCTUnwrap(PaneID(ko: pane))
        wait("the busy pane") { owner.testModel?.pane(id)?.mark == .running }
        owner.window.setFrameOrigin(NSPoint(x: -10000, y: -10000))
        owner.window.orderFront(nil)
        owner.confirmClose(.pane(id), name: "busy")
        let pending = try XCTUnwrap(owner.preparedAlert)
        wait("the close sheet") { pending.host.attachedSheet === pending.alert.window }
        pending.host.endSheet(pending.alert.window, returnCode: .alertFirstButtonReturn)
        wait("the confirmed pane is deleted") { owner.testModel?.pane(id) == nil }
    }

    func testClosingAWindowDeletesItOnTheServer() throws {
        let dir = try server()
        let sleep = #"{"pane":{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}}"#
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"s","windows":[{"name":"a","tree":\#(sleep)},{"name":"b","tree":\#(sleep)}]}]}}"#, dir: dir)
        let owner = try owner(dir)
        wait("two windows") { owner.navigation.windows.count == 2 }
        owner.confirmClose(.window(WindowID(number: 2)), name: "b")
        XCTAssertEqual(owner.preparedAlert?.alert.informativeText, "A program is still running in this window. Closing the window will end it.")
        XCTAssertEqual(owner.navigation.windows.count, 2)
        owner.respondToAlert(.alertFirstButtonReturn)
        wait("one window") { owner.navigation.windows.map(\.name) == ["a"] }
    }

    func testAServerOfAnotherTerminalRevisionOpensTheRestartSheetAndCloseKeepsTheBanner() throws {
        let own = KoClient.version
        let dir = try stateDir()
        let server = try KoFakeServer(directory: dir, version: #"{"protocol":"\#(own.`protocol`)","vt":"abc","build":"theirs"}"#)
        addTeardownBlock { server.stop() }
        let owner = try owner(dir, start: false)
        owner.testReconnectWait = { XCTFail("a mismatch must not wait for the retry grace") }
        owner.start()
        wait("the sheet") { owner.preparedAlert != nil }
        let alert = try XCTUnwrap(owner.preparedAlert).alert
        XCTAssertEqual(owner.testBanner.testText.title, "Disconnected from Local")
        XCTAssertEqual(alert.messageText, "Restart the local ko server")
        XCTAssertTrue(alert.informativeText.contains("abc"), alert.informativeText)
        XCTAssertTrue(alert.informativeText.contains("theirs"), alert.informativeText)
        XCTAssertEqual(alert.buttons.map(\.title), ["Restart Server", "Close"])
        let defaultDir = KoClient.defaultDir()
        let defaultAlert = WindowOwner.mismatchAlert(host: .local, code: KO_ERR_VT_MISMATCH, server: own, own: own, serverDir: defaultDir)
        XCTAssertEqual(defaultAlert.accessoryView?.subviews.compactMap { $0 as? NSTextField }.first?.stringValue, "ko kill-server --server '\(defaultDir)'")
        owner.respondToAlert(.alertSecondButtonReturn)
        XCTAssertEqual(owner.testBanner.testText.title, "Disconnected from Local")
        XCTAssertEqual(owner.testBanner.testText.button, "Reconnect")
        XCTAssertFalse(owner.testBanner.isHidden)
        XCTAssertFalse(owner.canNavigate)
    }

    func testMismatchClosesExistingViewsWithoutANoticeAndRestartOpensNewViews() throws {
        let upstream = try serverWithWindows([2])
        let dir = try stateDir()
        let socket = dir + "/socket"
        try FileManager.default.createSymbolicLink(atPath: socket, withDestinationPath: upstream + "/socket")
        let owner = try owner(dir)
        let ids = [PaneID(number: 1), PaneID(number: 2)]
        wait("both panes have views") {
            ids.allSatisfy { owner.testSession?.pane($0)?.koView != nil }
        }
        let panes = try ids.map { try XCTUnwrap(owner.testSession?.pane($0)) }
        let notices = owner.notices.testTransients.entries.map(\.title)
        let original = try XCTUnwrap(owner.testModel?.instance)
        try FileManager.default.removeItem(atPath: socket)
        _ = try mismatchServer(at: dir)
        let own = KoClient.version
        let incompatible = KoSchema.Version(build: "incompatible-test", protocol: own.protocol, vt: "abc")
        owner.connection.testDirectoryEvent(
            .mismatch(code: KO_ERR_VT_MISMATCH, server: incompatible, own: own),
            generation: owner.connection.generation
        )
        wait("the mismatch presents a restart sheet") { owner.preparedAlert != nil }
        wait("both old views close") { panes.allSatisfy { $0.koView == nil } }
        XCTAssertEqual(owner.notices.testTransients.entries.map(\.title), notices)
        owner.respondToAlert(.alertFirstButtonReturn)
        wait("the fresh welcome opens a view") {
            guard let instance = owner.testModel?.instance, instance != original,
                  let pane = owner.testModel?.selection.pane else { return false }
            return owner.testSession?.pane(pane)?.koView != nil
        }
    }

    private func reconnectFixture() throws -> (WindowOwner, ViewUpgradeGate, ReconnectClock) {
        let upstream = try serverWithWindows([1])
        let dir = try stateDir()
        let gate = try ViewUpgradeGate(path: dir + "/socket", upstream: upstream + "/socket")
        addTeardownBlock { gate.stop() }
        let owner = try owner(dir)
        let clock = ReconnectClock()
        owner.testReconnectWait = clock.wait
        wait("the first welcome and held view") { owner.testBanner.isHidden && gate.isHolding }
        return (owner, gate, clock)
    }

    func testARefusedViewUpgradeDoesNotFlashTheBannerBeforeTheNextWelcome() throws {
        let (owner, gate, clock) = try reconnectFixture()
        defer { clock.expire() }
        let first = owner.testClientID
        var shown = false
        let changed = owner.testBanner.changed
        owner.testBanner.changed = { [weak owner] in
            changed()
            if owner?.testBanner.isHidden == false { shown = true }
        }
        gate.holdClientJoins()
        gate.refuse(.failed)
        wait("the client retries before the banner deadline") { clock.waiting && gate.isHoldingJoin }
        XCTAssertTrue(owner.testBanner.isHidden)
        gate.releaseClientJoin()
        wait("the next welcome and held view") { owner.testClientID != first && gate.isHolding }
        clock.expire()
        gate.release()
        wait("the view restores after the retry") {
            owner.testSession?.pane(PaneID(number: 1))?.visualRestores == 1
        }
        XCTAssertFalse(shown)
    }

    func testALostServerShowsTheBannerWhenTheRetryGraceEnds() throws {
        let (owner, gate, clock) = try reconnectFixture()
        defer { clock.expire() }
        gate.release()
        wait("the view restores") { owner.testSession?.pane(PaneID(number: 1))?.visualRestores == 1 }
        gate.dropClients()
        wait("the client retries before the banner deadline") { clock.waiting && gate.isHoldingJoin }
        XCTAssertTrue(owner.testBanner.isHidden)
        clock.expire()
        wait("the banner after the retry grace") { !owner.testBanner.isHidden }
        XCTAssertEqual(owner.testBanner.testText.title, "Disconnected from Local")
        XCTAssertTrue(owner.testBanner.testText.detail.hasSuffix("Reconnecting…"))
    }

    func testADirectoryOnlyRecoveryCancelsAndResetsTheBanner() throws {
        let (owner, gate, clock) = try reconnectFixture()
        defer { clock.expire() }
        gate.release()
        let directory = owner.connection
        let token = directory.generation
        for expired in [false, true, true] {
            directory.testDirectoryEvent(.failed(code: KO_ERR_CLOSED, message: "directory down"), generation: token)
            wait("the directory starts its grace period") { clock.waiting }
            XCTAssertTrue(owner.testBanner.isHidden)
            if expired {
                clock.expire()
                wait("the banner deadline") { !owner.testBanner.isHidden }
            }
            directory.testDirectoryEvent(.welcome(client: "directory", fresh: false), generation: token)
            if !expired {
                clock.expire()
                wait("the cancelled task resumed") { clock.elapsed == 1 }
            }
            XCTAssertTrue(owner.testBanner.isHidden)
        }
    }

    func testTheBannerTracksBothRecoveryOrdersAndASecondWindowLoss() throws {
        let (owner, gate, clock) = try reconnectFixture()
        defer { clock.expire() }
        gate.release()
        let directory = owner.connection
        let token = directory.generation
        let window = try XCTUnwrap(owner.testClientID)
        for directoryFirst in [true, false] {
            let directoryDown = KoEvent.failed(code: KO_ERR_CLOSED, message: "directory down")
            let windowDown = KoEvent.failed(code: KO_ERR_CLOSED, message: "window down")
            let windowUp = KoEvent.welcome(client: window, fresh: false)
            let directoryUp = KoEvent.welcome(client: "directory", fresh: false)
            directory.testDirectoryEvent(directoryDown, generation: token)
            wait("the directory starts its grace period") { clock.waiting }
            owner.testReceive(windowDown)
            owner.testReceive(windowUp)
            owner.testReceive(windowDown)
            XCTAssertTrue(owner.testBanner.isHidden)
            clock.expire()
            wait("the grace ends while the links are down") { !owner.testBanner.isHidden }
            if directoryFirst { directory.testDirectoryEvent(directoryUp, generation: token) }
            else { owner.testReceive(windowUp) }
            XCTAssertFalse(owner.testBanner.isHidden)
            if directoryFirst { owner.testReceive(windowUp) }
            else { directory.testDirectoryEvent(directoryUp, generation: token) }
            XCTAssertTrue(owner.testBanner.isHidden)
        }
    }

    func testRestartReplacesAnIncompatibleProcessWithTheBundledServerAndCreatesTheFirstSession() throws {
        let dir = try mismatchServer()
        let owner = try owner(dir)
        wait("the mismatch sheet") { owner.preparedAlert != nil }
        let alert = try XCTUnwrap(owner.preparedAlert).alert
        XCTAssertEqual(alert.buttons.map(\.title), ["Restart Server", "Close"])
        XCTAssertTrue(alert.informativeText.contains("different version"))
        XCTAssertTrue(alert.informativeText.contains("incompatible-test"))
        XCTAssertTrue(alert.informativeText.contains(KoClient.version.build))
        let command = try XCTUnwrap(alert.accessoryView?.subviews.compactMap { $0 as? NSTextField }.first)
        XCTAssertTrue(command.isSelectable)
        XCTAssertEqual(command.stringValue, "ko kill-server --server '\(dir)'")
        XCTAssertEqual(alert.window.defaultButtonCell, alert.buttons[1].cell as? NSButtonCell)
        XCTAssertEqual(alert.buttons[0].keyEquivalent, "")
        owner.respondToAlert(.alertFirstButtonReturn)
        wait("the bundled server attaches and creates the first session") { self.names(owner) == ["session"] && owner.testBanner.isHidden }
        struct Version: Decodable {
            let vt: String
            let build: String
        }
        let version = try JSONDecoder().decode(Version.self, from: Data(output(["api", "/version"], dir: dir).utf8))
        XCTAssertEqual(version.vt, KoClient.version.vt)
        XCTAssertEqual(version.build, KoClient.version.build)
    }

    func testARefusedHelloShowsTheServerErrorWithoutTheWelcomeTimeout() throws {
        let dir = try stateDir()
        let server = try KoFakeServer(directory: dir, version: nil, refusal: "missing field `required_extra`")
        defer { server.stop() }
        let owner = try owner(dir)
        wait("the refusal") { owner.testBanner.testText.button == "Restart Server" }
        XCTAssertTrue(owner.testBanner.testText.detail.hasPrefix("missing field `required_extra`"))
        XCTAssertEqual(owner.testBanner.testText.title, "The ko server refused the connection")
    }

    func testRestartAfterRefusalReplacesTheLocalServerAndItsPanes() throws {
        let dir = try stateDir()
        let owner = try owner(dir)
        wait("the first session") { self.names(owner) == ["session"] && owner.testBanner.isHidden }
        _ = try XCTUnwrap(owner.testClient).edit(.renameSession(.init(name: "before-restart", session: SessionID(number: 1))))
        wait("the old session") { self.names(owner) == ["before-restart"] }
        owner.refused("hello refused")
        let stack = try XCTUnwrap(owner.testBanner.subviews.first as? NSStackView)
        try XCTUnwrap(stack.arrangedSubviews.compactMap { $0 as? NSButton }.first).performClick(nil)
        wait("the replacement server") { self.names(owner) == ["session"] && owner.testBanner.isHidden }
    }

    func testARefusalShowsTheServerTextAndOnlyLocalOffersRestart() throws {
        let dir = try stateDir()
        let local = try owner(dir, start: false)
        local.refused("missing field `required_extra`")
        XCTAssertEqual(local.testBanner.testText.title, "The ko server refused the connection")
        XCTAssertTrue(local.testBanner.testText.detail.hasPrefix("missing field `required_extra`"))
        XCTAssertTrue(local.testBanner.testText.detail.contains(WindowOwner.restartWarning))
        XCTAssertEqual(local.testBanner.testText.button, "Restart Server")
        XCTAssertFalse(local.canNavigate)
        let remote = privateOwner(host: .remote("example"), runtime: local.runtime, start: false)
        defer { remote.close() }
        remote.refused("missing field `required_extra`")
        XCTAssertEqual(remote.testBanner.testText.detail, "missing field `required_extra`")
        XCTAssertEqual(remote.testBanner.testText.button, "Reconnect")
        XCTAssertNil(remote.preparedAlert)
    }

    func testAServerThatNeverWelcomesEndsInTheStartBannerAtTheDeadline() throws {
        let dir = try stateDir()
        let server = try KoFakeServer(directory: dir, version: nil)
        let timeout = WindowOwner.welcomeTimeout
        WindowOwner.welcomeTimeout = 0.3
        addTeardownBlock { @MainActor in
            WindowOwner.welcomeTimeout = timeout
            server.stop()
        }
        let owner = try owner(dir)
        wait("the deadline") { owner.testBanner.testText.title == "Kido could not reach Local" }
        XCTAssertTrue(owner.testBanner.testText.detail.contains("did not welcome"), owner.testBanner.testText.detail)
        XCTAssertEqual(owner.testBanner.testText.button, "Start")
    }

    func testWindowMenuHasZoom() throws {
        let owner = try owner(try server(), start: false)
        let menus = SessionMenus()
        menus.update(SessionModel())
        let zoom = try XCTUnwrap(menus.window.items.first { $0.title == "Zoom" })
        XCTAssertEqual(zoom.action, #selector(NSWindow.performZoom(_:)))
        XCTAssertNil(zoom.target)
        owner.window.setFrame(NSRect(x: 100, y: 100, width: 600, height: 400), display: false)
        owner.window.makeKeyAndOrderFront(nil)
        XCTAssertTrue(owner.window.validateMenuItem(zoom))
        let before = owner.window.frame
        XCTAssertTrue(NSApp.sendAction(try XCTUnwrap(zoom.action), to: owner.window, from: zoom))
        wait("window zooms") { owner.window.frame != before }
        XCTAssertTrue(owner.window.isZoomed)
    }
}
