import AppKit
import SidebarFeed
import KoModel
import KoClientKit
import PaneGeometry
import XCTest
@testable import Kido

@MainActor final class FileMenuTests: VisualTestCase {
    func testConnectMenusAndPalette() throws {
        let app = AppDelegate()
        let menu = app.mainMenu()
        let file = try XCTUnwrap(menu.items.first { $0.title == "File" }?.submenu)
        let dock = try XCTUnwrap(app.applicationDockMenu(NSApp))
        let local = try XCTUnwrap(file.items.first { $0.action == #selector(AppDelegate.connectLocalHost) })
        let remote = try XCTUnwrap(file.items.first { $0.action == #selector(AppDelegate.connectRemoteHost) })
        XCTAssertEqual(file.index(of: remote), file.index(of: local) + 1)
        XCTAssertTrue(file.items[file.index(of: local) - 1].isSeparatorItem)
        XCTAssertEqual(local.keyEquivalent, "")
        XCTAssertEqual(local.keyEquivalentModifierMask, [])
        XCTAssertEqual(dock.items.map(\.title), [local.title, remote.title])
        for (item, source) in zip(dock.items, [local, remote]) {
            XCTAssertEqual(item.action, source.action)
            XCTAssertTrue(item.target === app)
            XCTAssertTrue(source.target === app)
        }
        let entries = PaletteEntry.commands(menu, owner: nil, responder: nil)
        var opened: [Kido.Host] = []
        app.routes.ready(isDefaultLaunch: false) { host, cause in
            opened.append(host)
            XCTAssertEqual(cause.label, "new window")
        }
        let entry = try XCTUnwrap(entries.first { $0.title == local.title })
        guard case .run(let run) = entry.operation else { return XCTFail("Local must run the shared action") }
        run()
        app.connectLocalHost()
        XCTAssertEqual(opened, [.local, .local])
    }

    func testNewAgentIsUnderNewWindow() throws {
        let file = try XCTUnwrap(AppDelegate().mainMenu().items.first { $0.title == "File" }?.submenu)
        let window = try XCTUnwrap(file.items.first { $0.title == "New Window" })
        let agent = file.items[file.index(of: window) + 1]
        XCTAssertEqual(agent.title, "New Agent")
        XCTAssertEqual(agent.action, #selector(PaneView.runCommand(_:)))
        XCTAssertEqual(agent.keyEquivalent, "N")
        XCTAssertEqual(agent.keyEquivalentModifierMask, .command)
        guard case .newWindow(.agent) = agent.representedObject as? PaneCommand else { return XCTFail("New Agent must make an agent window") }
        guard case .newWindow(.shell) = window.representedObject as? PaneCommand else { return XCTFail("New Window must make a shell window") }
    }

    func testSessionAndWindowMenusRequireACurrentSessionButCloseWindowDoesNot() throws {
        let board = NSPasteboard(name: .init("empty-menu-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        let owner = try XCTUnwrap(app.open(.local, start: false))
        defer { owner.close() }
        let menu = app.mainMenu()
        for title in ["Session", "Window"] {
            let submenu = try XCTUnwrap(menu.items.first { $0.title == title }?.submenu)
            for item in submenu.items where item.target is SessionMenus {
                XCTAssertFalse((item.target as! SessionMenus).validateMenuItem(item), item.title)
            }
        }
        let file = try XCTUnwrap(menu.items.first { $0.title == "File" }?.submenu)
        let close = try XCTUnwrap(file.items.first { $0.title == "Close Window" })
        XCTAssertTrue(app.validateMenuItem(close))
        let entries = PaletteEntry.commands(menu, owner: owner, responder: nil)
        XCTAssertTrue(entries.contains { $0.title == "Close Window" })
        XCTAssertFalse(entries.contains { ["Rename Session…", "Close Session", "Next Window", "Previous Window"].contains($0.title) })
        app.closeWindow()
        XCTAssertFalse(owner.alive)
    }

    func testConnectionEntryPointsReuseOwners() async throws {
        let board = NSPasteboard(name: .init("entry-routing-" + UUID().uuidString))
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let previousDelegate = NSApp.delegate
        defer { NSApp.delegate = previousDelegate; board.releaseGlobally() }
        enum Entry: CaseIterable { case url, intent, typed, recent, file, dock, palette }
        for entry in Entry.allCases {
            for cold in [true, false] {
                let app = AppDelegate(runtime: runtime)
                NSApp.delegate = app
                let host: Kido.Host = switch entry {
                case .file, .dock, .palette: .local
                case .url, .intent, .typed, .recent: .remote("routing-host")
                }
                func request() async throws {
                    switch entry {
                    case .url: app.application(NSApp, open: [try XCTUnwrap(URL(string: "kido-app://routing-host"))])
                    case .intent:
                        let intent = ConnectRemoteHost()
                        intent.host = "routing-host"
                        _ = try await intent.perform()
                    case .typed:
                        app.connectRemoteHost()
                        let palette = try XCTUnwrap(app.palettePanel?.palette)
                        palette.field.stringValue = "routing-host"
                        palette.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification, object: palette.field))
                        palette.choose(try XCTUnwrap(palette.shown.firstIndex { $0.entry.id == .connectTyped }))
                    case .recent:
                        app.routes.remember(host)
                        app.connectRemoteHost()
                        let palette = try XCTUnwrap(app.palettePanel?.palette)
                        palette.choose(0)
                    case .file, .dock:
                        let menu = entry == .dock ? try XCTUnwrap(app.applicationDockMenu(NSApp)) : try XCTUnwrap(app.mainMenu().items.first { $0.title == "File" }?.submenu)
                        let item = try XCTUnwrap(menu.items.first { $0.action == #selector(AppDelegate.connectLocalHost) })
                        XCTAssertTrue(NSApp.sendAction(try XCTUnwrap(item.action), to: item.target, from: item))
                    case .palette:
                        let entries = PaletteEntry.commands(app.mainMenu(), owner: nil, responder: nil)
                        let command = try XCTUnwrap(entries.first { $0.title == "Connect to Local Host" })
                        guard case .run(let run) = command.operation else { return XCTFail("Local action missing") }
                        run()
                    }
                }
                if cold { try await request(); try await request(); XCTAssertTrue(app.owners.isEmpty) }
                app.routes.ready(isDefaultLaunch: false) { host, cause in _ = app.open(host, start: false, cause: cause) }
                if !cold {
                    _ = app.applicationOpenUntitledFile(NSApp)
                    XCTAssertTrue(app.owners.isEmpty)
                    try await request(); try await request()
                }
                _ = app.applicationOpenUntitledFile(NSApp)
                XCTAssertEqual(app.owners.count, 1, "\(entry), cold=\(cold)")
                let first = try XCTUnwrap(app.owners.first)
                XCTAssertEqual(first.host, host)
                let snapshot = sidebarFixture()
                first.testReceive(snapshot)
                let target = try XCTUnwrap(snapshot.sessions.last)
                let second = try XCTUnwrap(app.open(host, start: false, initialTarget: .init(instance: snapshot.serverInstance, session: target.id)))
                XCTAssertFalse(first === second)
                let position = try XCTUnwrap(PaneProjection(snapshot).placements.values.first { $0.session == target.id })
                second.testReceive(sidebarFixture { $0.client = position })
                first.windowDidBecomeKey(Notification(name: NSWindow.didBecomeKeyNotification, object: first.window))
                second.windowDidBecomeKey(Notification(name: NSWindow.didBecomeKeyNotification, object: second.window))
                let before = app.owners.map { $0.snapshot?.client }
                try await request()
                XCTAssertEqual(app.owners.count, 2)
                XCTAssertEqual(app.owners.map { $0.snapshot?.client }, before)
                XCTAssertTrue(app.reopenOwner === second)
                app.owners.forEach { $0.close() }
                try await request(); try await request()
                XCTAssertEqual(app.owners.count, 1)
                XCTAssertTrue(app.owners[0].connection === first.connection)
                app.owners.forEach { $0.close() }
                app.closePalette()
            }
        }
    }

    func testConnectRetriesAStoppedConnection() async throws {
        let dir = try koServerDir()
        let socket = try await KoServer.launch(dir: dir)
        try await koPut(dir, #"[{"name":"one","windows":[{"name":"a","tree":\#(koPane())}]}]"#)
        let board = NSPasteboard(name: .init("connect-retry-" + UUID().uuidString))
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        defer { board.releaseGlobally() }
        for keepWindow in [true, false] {
            let app = AppDelegate(runtime: runtime)
            var attempts = 0
            app.testConfigureConnection = { connection in
                connection.testConnect = { () async throws(Failure) -> KoEndpoint in
                    attempts += 1
                    if attempts == 1 { throw Failure(message: "First attempt failed") }
                    return .unix(socket)
                }
            }
            defer { app.owners.forEach { $0.close() }; app.connections.forEach { $0.close() } }
            app.routes.ready(isDefaultLaunch: false) { host, cause in _ = app.open(host, cause: cause) }
            app.routes.connect(.remote("retry-host"))
            let first = try XCTUnwrap(app.owners.first)
            try await wait("first Connect fails") { if case .down(_, .stopped) = first.connection.state { true } else { false } }
            XCTAssertEqual(attempts, 1)
            if !keepWindow { first.close() }
            app.routes.connect(.remote("retry-host"))
            let connected = try XCTUnwrap(app.owners.first)
            try await wait("second Connect retries") { connected.snapshot != nil }
            XCTAssertEqual(attempts, 2)
            XCTAssertEqual(app.owners.count, 1)
            XCTAssertEqual(connected === first, keepWindow)
        }
    }

    func testAutomaticAttachmentReservesTheFirstSession() async throws {
        let dir = try koServerDir()
        let socket = try await KoServer.launch(dir: dir)
        try await koPut(dir, #"[{"name":"one","windows":[{"name":"a","tree":\#(koPane())}]}]"#)
        let board = NSPasteboard(name: .init("connect-reservation-" + UUID().uuidString))
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(socket) }
        defer { app.owners.forEach { $0.close() }; app.connections.forEach { $0.close() }; board.releaseGlobally() }
        let automatic = try XCTUnwrap(app.open(.remote("reservation-host"), start: false))
        automatic.connection.start()
        try await wait("directory before automatic attachment") { automatic.connection.model != nil }
        let model = try XCTUnwrap(automatic.connection.model)
        let target = WindowOwner.InitialTarget(instance: ServerInstance(model.instance), session: try XCTUnwrap(model.layout.layout.openSessions.first?.id))
        let explicit = try XCTUnwrap(app.open(automatic.host, start: false, initialTarget: target))
        XCTAssertFalse(automatic === explicit)
        automatic.start()
        explicit.start()
        try await wait("automatic yields to the requested first session") { !automatic.alive && explicit.snapshot?.client.session == target.session }
        XCTAssertEqual(app.owners.count, 1)
        explicit.close()
        let reserved = try XCTUnwrap(app.open(explicit.host, start: false))
        XCTAssertTrue(reserved.showsOrRequests(target))
        XCTAssertTrue(app.open(explicit.host, start: false, initialTarget: target) === reserved)
        XCTAssertEqual(app.owners.count, 1)
    }

    func testLocalConnectKeepsPersistentConnection() throws {
        let board = NSPasteboard(name: .init("local-connect-" + UUID().uuidString))
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let app = AppDelegate(runtime: runtime)
        defer {
            app.owners.forEach { $0.close() }
            board.releaseGlobally()
        }
        app.connectLocalHost()
        app.routes.ready(isDefaultLaunch: false) { host, cause in _ = app.open(host, start: false, cause: cause) }
        XCTAssertEqual(app.owners.map(\.host), [.local])
        app.owners.forEach { $0.close() }
        _ = app.open(.remote("alias"), start: false)
        app.connectLocalHost()
        app.connectLocalHost()
        XCTAssertEqual(app.owners.filter(\.alive).map(\.host), [.remote("alias"), .local])
        let local = try XCTUnwrap(app.owners.first { $0.alive && $0.host == .local })
        local.close()
        XCTAssertNotNil(app.connections.first { $0.host == .local })
    }

    func testColdURLAndPaletteRoutingAndVanishedTarget() async throws {
        let dir = try koServerDir()
        let socket = try await KoServer.launch(dir: dir)
        try await koPut(dir, #"[{"name":"one","windows":[{"name":"a","tree":\#(koPane())}]},{"name":"two","windows":[{"name":"b","tree":\#(koPane())},{"name":"c","tree":\#(koPane())}]},{"name":"three","windows":[{"name":"d","tree":\#(koPane())}]},{"name":"four","windows":[{"name":"e","tree":\#(koPane())}]}]"#)
        let board = NSPasteboard(name: .init("cold-routing-" + UUID().uuidString))
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        defer { app.owners.forEach { $0.close() }; board.releaseGlobally() }
        let local = try XCTUnwrap(app.open(.local, start: false))
        local.connection.testServerDir = dir
        local.start()
        try await wait("Local directory connects") { local.connection.model != nil }
        let localConnection = local.connection
        local.close()
        app.application(NSApp, open: [try XCTUnwrap(URL(string: "kido-app://routing-host"))])
        app.routes.ready(isDefaultLaunch: false) { host, cause in
            let owner = app.open(host, start: false, cause: cause)!
            owner.connection.testEndpoint = .unix(socket)
            owner.start()
        }
        _ = app.applicationOpenUntitledFile(NSApp)
        let first = try XCTUnwrap(app.owners.first)
        XCTAssertEqual(app.owners.map(\.host), [.remote("routing-host")])
        XCTAssertNotNil(localConnection.model)
        try await wait("remote first session") { first.snapshot?.client.session == SessionID(number: 1) }
        let instance = try XCTUnwrap(first.snapshot?.serverInstance)
        let second = try XCTUnwrap(app.open(first.host, initialTarget: .init(instance: instance, session: SessionID(number: 2))))
        try await wait("second explicit session") { second.snapshot?.client.session == SessionID(number: 2) }
        let anchor = first.snapshot?.client
        let pane = PaneID(number: 3)
        let entry = try XCTUnwrap(app.paletteEntries(owner: first, responder: nil).first { if case .pane(let position) = $0.id { return position.pane == pane }; return false })
        guard case .run(let jump) = entry.operation else { return XCTFail("Pane must jump") }
        jump()
        try await wait("palette selects pane in other owner") { second.snapshot?.client.pane == pane }
        XCTAssertEqual(first.snapshot?.client, anchor)
        let fallback = try XCTUnwrap(app.open(first.host, start: false, initialTarget: .init(instance: instance, session: SessionID(number: 3))))
        _ = try await ko(["api", "-X", "DELETE", "/sessions/session_3"], dir: dir)
        fallback.start()
        try await wait("occupied first session closes fallback attachment") { !fallback.alive }
        XCTAssertTrue(first.notices.testTransients.entries.contains { $0.title == "The session is no longer available" })
        XCTAssertEqual(app.owners.count, 2)
        XCTAssertEqual(first.snapshot?.client, anchor)
        XCTAssertEqual(second.snapshot?.client.pane, pane)
    }

    func testLocalMenuRespectsColdRemoteGate() {
        let app = AppDelegate()
        var opened: [Kido.Host] = []
        app.routes.ready(isDefaultLaunch: false) { host, _ in opened.append(host) }
        app.newSession()
        XCTAssertTrue(opened.isEmpty)
        app.routes.connect(.remote("alias"))
        app.newSession()
        XCTAssertEqual(opened, [.remote("alias"), .local])
    }

    func testDockReopenKeepsTheMostRecentWindow() throws {
        let board = NSPasteboard(name: .init("dock-order-" + UUID().uuidString))
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        defer {
            app.owners.forEach { $0.close() }
            board.releaseGlobally()
        }
        let first = try XCTUnwrap(app.open(.local, start: false))
        let snapshot = sidebarFixture()
        first.testReceive(snapshot)
        let second = try XCTUnwrap(app.open(.local, start: false, initialTarget: .init(instance: snapshot.serverInstance, session: try XCTUnwrap(snapshot.sessions.last).id)))
        first.windowDidBecomeKey(Notification(name: NSWindow.didBecomeKeyNotification, object: first.window))
        second.windowDidBecomeKey(Notification(name: NSWindow.didBecomeKeyNotification, object: second.window))
        XCTAssertTrue(app.reopenOwner === second)
        second.window.setIsVisible(true)
        let order = NSApp.orderedWindows
        let key = NSApp.keyWindow
        XCTAssertTrue(app.applicationShouldHandleReopen(NSApp, hasVisibleWindows: true))
        XCTAssertEqual(NSApp.orderedWindows, order)
        XCTAssertTrue(NSApp.keyWindow === key)
        XCTAssertTrue(app.reopenOwner === second)
        first.window.miniaturize(nil)
        second.window.miniaturize(nil)
        first.window.orderOut(nil)
        second.window.orderOut(nil)
        XCTAssertFalse(app.applicationShouldHandleReopen(NSApp, hasVisibleWindows: true))
        XCTAssertTrue(app.reopenOwner === second)
        second.close()
        XCTAssertTrue(app.reopenOwner === first)
    }

    func testDockReopenWithoutAWindowOpensAndConnectsLocal() async throws {
        let dir = try await koLaunched()
        let board = NSPasteboard(name: .init("kr-" + UUID().uuidString))
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let app = AppDelegate(runtime: runtime)
        addTeardownBlock { @MainActor in
            app.owners.forEach { $0.close() }
            board.releaseGlobally()
        }
        var dialed: [WindowOwner.DialCause] = []
        app.routes.ready(isDefaultLaunch: true) { host, cause in
            dialed.append(cause)
            let owner = app.open(host, start: false, cause: cause)
            owner?.connection.testServerDir = dir
            owner?.start()
        }
        for round in 1...2 {
            XCTAssertFalse(app.applicationShouldHandleReopen(NSApp, hasVisibleWindows: false))
            XCTAssertEqual(dialed.map(\.label), Array(repeating: "reopen", count: round))
            let owner = try XCTUnwrap(app.owners.last)
            XCTAssertEqual(owner.host, .local)
            try await wait("reopened Local window \(round) connects") { owner.canNavigate && owner.snapshot?.sessions.isEmpty == false }
            owner.close()
            XCTAssertFalse(owner.alive)
        }
    }
}
