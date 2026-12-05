import AppKit
import KoModel
import SidebarFeed
import SnapshotTesting
import XCTest
@testable import Kido

private func sessionMenuRows(place: SessionMenuRow.Place, sessions: [SessionNodes], selected: SessionID?, elsewhere: Set<SessionID>, allGroups: Bool = false) -> [SessionMenuRow] {
    let local = UUID(uuidString: "00000000-0000-0000-0000-000000000001")!
    let remote = UUID(uuidString: "00000000-0000-0000-0000-000000000002")!
    let instance = ServerInstance("fixture")
    let id = place == .local ? local : remote
    func snapshot(_ sessions: [SessionNodes]) -> SessionMenuRow.Directory {
        .init(instance: instance, sessions: sessions)
    }
    var groups = [SessionMenuRow.Group(id: id, place: place, directory: snapshot(sessions))]
    if allGroups {
        if place == .local {
            groups.append(.init(id: remote, place: .remote("andrey@devbox"), directory: snapshot([SessionNodes(id: SessionID(number: 0), name: "api", nodes: []), SessionNodes(id: SessionID(number: 1), name: "deploy", nodes: [])])))
        } else {
            groups.insert(.init(id: local, place: .local, directory: snapshot(["kido", "website", "notes"].enumerated().map { SessionNodes(id: SessionID(number: UInt32($0.offset)), name: $0.element, nodes: []) })), at: 0)
        }
    }
    return SidebarFeed.sessionMenuRows(groups: groups, selected: selected.map { .init(place: id, instance: instance, session: $0) }, elsewhere: Set(elsewhere.map { .init(place: id, instance: instance, session: $0) }))
}

@MainActor final class SessionMenuTests: VisualTestCase {
    func testSessionActivationUsesMRUAndNewWindowTarget() async throws {
        let dir = try koServerDir()
        _ = try await KoServer.launch(dir: dir)
        try await koPut(dir, #"[{"name":"main","windows":[{"name":"first","tree":\#(koPane())}]},{"name":"work","windows":[{"name":"second","tree":\#(koPane())}]}]"#)
        let previous = delegate.owners.filter { $0.alive && $0.host == .local }
        previous.forEach { $0.close() }
        addTeardownBlock { @MainActor in
            delegate.closeSessionMenu(.moved)
            delegate.owners.filter { $0.alive && $0.host == .local }.forEach { $0.close() }
            if !previous.isEmpty { delegate.open(.local, start: false) }
        }
        let anchor = try XCTUnwrap(delegate.open(.local, start: false))
        anchor.connection.testServerDir = dir
        anchor.start()
        try await wait("anchor sessions") { anchor.snapshot?.sessions.count == 2 }
        let snapshot = try XCTUnwrap(anchor.snapshot)
        let target = try XCTUnwrap(snapshot.sessions.first { $0.id != anchor.navigation.session }?.id)
        let original = try XCTUnwrap(anchor.navigation.session)
        let initial = WindowOwner.InitialTarget(instance: snapshot.serverInstance, session: target)
        let second = try XCTUnwrap(delegate.open(.local, initialTarget: initial))
        let third = try XCTUnwrap(delegate.open(.local, initialTarget: initial))
        try await wait("both requested selections") { second.navigation.session == target && third.navigation.session == target }
        XCTAssertTrue(second.connection === anchor.connection)
        let policy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.regular)
        defer { NSApp.setActivationPolicy(policy) }
        NSApp.activate(ignoringOtherApps: true)
        second.window.makeKeyAndOrderFront(nil)
        try await wait("second key", within: 5) { NSApp.isActive && second.window.isKeyWindow }
        third.window.makeKeyAndOrderFront(nil)
        try await wait("third key", within: 5) { third.window.isKeyWindow }
        anchor.window.makeKeyAndOrderFront(nil)
        try await wait("anchor key", within: 5) { anchor.window.isKeyWindow }
        delegate.showSessionMenu(in: anchor)
        try XCTUnwrap(delegate.sessionMenuPanel).activate(.session(.init(place: anchor.connection.id, instance: snapshot.serverInstance, session: target), newWindow: false))
        try await wait("the most recent matching window becomes key") { third.window.isKeyWindow }
        XCTAssertEqual(anchor.navigation.session, original)
        XCTAssertEqual(try anchor.testClient?.model().selection.session, original)
        XCTAssertEqual(try second.testClient?.model().selection.session, target)
        third.close()
        delegate.visualActivateSession(target, instance: snapshot.serverInstance, in: anchor, newWindow: false)
        try await wait("the remaining matching window becomes key") { second.window.isKeyWindow }
        let count = delegate.owners.count
        delegate.visualActivateSession(target, instance: snapshot.serverInstance, in: anchor, newWindow: true)
        XCTAssertEqual(delegate.owners.count, count + 1)
        let opened = try XCTUnwrap(delegate.owners.last)
        try await wait("new native window selects the requested session") { opened.navigation.session == target }
        XCTAssertEqual(anchor.navigation.session, original)
        delegate.visualActivateSession(target, instance: ServerInstance("stale"), in: anchor, newWindow: true)
        XCTAssertEqual(delegate.owners.count, count + 1)
        let missing = try XCTUnwrap(delegate.open(.local, initialTarget: .init(instance: snapshot.serverInstance, session: SessionID(number: .max))))
        try await wait("the missing target falls back to the first session and reports a notice", within: 5) {
            missing.navigation.session == snapshot.sessions.first?.id && missing.testClient != nil
                && (try? missing.testClient?.model().selection.session) == snapshot.sessions.first?.id
                && missing.notices.testTransients.entries.contains { $0.title == "The session is no longer available" }
        }
        XCTAssertEqual(try missing.testClient?.model().selection.session, snapshot.sessions.first?.id)
        XCTAssertTrue(missing.testBanner.isHidden)
        XCTAssertTrue(missing.alive)
    }

    func testKeysScrollAndEmptyCommands() throws {
        let panel = SessionMenuPanel()
        defer { panel.close() }
        let sessions = (0..<30).map { SessionNodes(id: SessionID(number: UInt32($0)), name: $0 == 12 ? "Website" : $0 == 25 ? "2-build" : "session-\($0)", nodes: []) }
        panel.update(sessionMenuRows(place: .local, sessions: sessions, selected: sessions[2].id, elsewhere: []))
        XCTAssertEqual(panel.visualSelectedIndex, 3)
        let owner = try XCTUnwrap(delegate.open(.local, start: false))
        defer { owner.close() }
        let anchor = try XCTUnwrap(SessionMenuPanel.Anchor(title: owner.sidebar.sessionTitle, contentHeight: 200))
        panel.place(anchor)
        XCTAssertEqual(panel.frame.height, 192)
        let scroll = try XCTUnwrap(panel.contentView?.subviews.first { $0 is NSScrollView } as? NSScrollView)
        XCTAssertGreaterThan(try XCTUnwrap(scroll.documentView).frame.height, scroll.contentSize.height)
        scroll.contentView.scroll(to: NSPoint(x: 0, y: 400))
        scroll.reflectScrolledClipView(scroll.contentView)
        let position = scroll.contentView.bounds.origin
        XCTAssertFalse(panel.update(sessionMenuRows(place: .local, sessions: sessions, selected: sessions[2].id, elsewhere: [])))
        panel.place(anchor)
        XCTAssertEqual(scroll.contentView.bounds.origin, position)
        var actions: [String] = []
        panel.activate = {
            switch $0 {
            case .session(let target, let newWindow): actions.append("\(target.session):\(newWindow)")
            case .command(let command): actions.append(command == .rename ? "rename" : "close")
            case .create: actions.append("create")
            }
        }
        var dismissed = false
        panel.dismiss = { dismissed = true }
        let key: (UInt16, String, NSEvent.ModifierFlags, TimeInterval) throws -> Void = { code, text, modifiers, time in
            panel.keyDown(with: try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: modifiers, timestamp: time, windowNumber: panel.windowNumber, context: nil, characters: text, charactersIgnoringModifiers: text, isARepeat: false, keyCode: code)))
        }
        try key(126, "", [], 1)
        XCTAssertEqual(panel.visualSelectedIndex, 2)
        try key(126, "", [], 2)
        try key(126, "", [], 3)
        XCTAssertEqual(panel.visualSelectedIndex, 1)
        try key(13, "w", [], 4)
        try key(14, "E", [], 4.2)
        XCTAssertEqual(panel.visualSelectedIndex, 13)
        try key(36, "\r", .option, 4.3)
        XCTAssertEqual(actions, ["\(sessions[12].id):true"])
        try key(1, "s", [], 6)
        XCTAssertEqual(panel.visualSelectedIndex, 1)
        try key(19, "2", [], 7.1)
        try key(27, "-", [], 7.2)
        try key(11, "b", [], 7.3)
        XCTAssertEqual(panel.visualSelectedIndex, 26)
        for number in 0..<33 { try key(125, "", [], Double(number + 7)) }
        XCTAssertEqual(panel.visualSelectedIndex, 33)
        try key(36, "\r", [], 41)
        XCTAssertEqual(actions.last, "close")
        try key(53, "", [], 42)
        XCTAssertTrue(dismissed)
        panel.update(sessionMenuRows(place: .local, sessions: [], selected: nil, elsewhere: []))
        actions = []
        try key(125, "", [], 43)
        try key(36, "\r", [], 44)
        XCTAssertTrue(actions.isEmpty)
    }

    func testDismissalsAndPanelExclusion() throws {
        let owner = try XCTUnwrap(delegate.open(.local, start: false))
        defer { delegate.closeSessionMenu(.moved); delegate.closePalette(.moved); owner.close() }
        owner.window.appearance = NSAppearance(named: .darkAqua)
        delegate.showSessionMenu(in: owner)
        let panel = try XCTUnwrap(delegate.sessionMenuPanel)
        XCTAssertEqual(panel.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]), .darkAqua)
        owner.window.appearance = NSAppearance(named: .aqua)
        owner.snapshotReceived()
        XCTAssertEqual(panel.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]), .aqua)
        panel.keyDown(with: try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: panel.windowNumber, context: nil, characters: "", charactersIgnoringModifiers: "", isARepeat: false, keyCode: 53)))
        XCTAssertNil(delegate.sessionMenuPanel)
        delegate.showSessionMenu(in: owner)
        NotificationCenter.default.post(name: NSApplication.didResignActiveNotification, object: NSApp)
        XCTAssertNil(delegate.sessionMenuPanel)
        delegate.showSessionMenu(in: owner)
        NotificationCenter.default.post(name: NSWindow.didBecomeKeyNotification, object: owner.window)
        XCTAssertNil(delegate.sessionMenuPanel)
        delegate.showSessionMenu(in: owner)
        try XCTUnwrap(delegate.sessionMenuPanel).resignKey()
        XCTAssertNil(delegate.sessionMenuPanel)
        delegate.showSessionMenu(in: owner)
        let event = try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDown, location: NSPoint(x: 400, y: 200), modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: owner.window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        NSApp.postEvent(event, atStart: true)
        let queued = try XCTUnwrap(NSApp.nextEvent(matching: .leftMouseDown, until: Date().addingTimeInterval(1), inMode: .default, dequeue: true))
        NSApp.sendEvent(queued)
        XCTAssertNil(delegate.sessionMenuPanel)
        delegate.showSessionMenu(in: owner)
        delegate.togglePalette()
        XCTAssertNil(delegate.sessionMenuPanel)
        XCTAssertNotNil(delegate.palettePanel)
        delegate.showSessionMenu(in: owner)
        XCTAssertNil(delegate.palettePanel)
        XCTAssertNotNil(delegate.sessionMenuPanel)
    }

    func testState1Open() async throws { try await snapshot(.open) }
    func testState2PointedSession() async throws { try await snapshot(.pointed) }
    func testState3OtherWindow() async throws { try await snapshot(.elsewhere) }
    func testState7NewSession() async throws { try await snapshot(.create) }
    func testState8RemoteTitle() async throws { try await snapshot(.remote) }
    func testState9LongRemoteTitle() async throws { try await snapshot(.longTitle) }

    private enum State { case open, pointed, elsewhere, create, remote, longTitle }
    private func snapshot(_ state: State, testName: String = #function) async throws {
        let config = FileManager.default.temporaryDirectory.appendingPathComponent("session-menu-\(UUID().uuidString).yaml")
        defer { try? FileManager.default.removeItem(at: config) }
        let board = NSPasteboard(name: .init("session-menu-\(UUID().uuidString)"))
        defer { board.releaseGlobally() }
        for (mode, hex, appearance) in [("light", "fff9ec", NSAppearance.Name.aqua), ("dark", "171717", .darkAqua)] {
            try configYAML(at: config, background: hex).write(to: config, atomically: true, encoding: .utf8)
            let runtime = try XCTUnwrap(GhosttyRuntime(configFile: config.path, pasteboard: board))
            let owner = privateOwner(host: .local, runtime: runtime, start: false)
            defer { runtime.onConfigChange = {}; owner.close() }
            owner.testBanner.isHidden = true
            let remote = state == .remote || state == .longTitle
            let names = remote ? [state == .longTitle ? "nightly-integration-tests" : "api", "deploy"] : ["kido", "website", "notes"]
            let sessions = names.enumerated().map { SessionNodes(id: SessionID(number: UInt32($0.offset)), name: $0.element, nodes: []) }
            let model = SessionModel(sessions: sessions.map { .init(id: $0.id, name: $0.name, window: WindowID(number: 0)) }, session: sessions[0].id)
            let identity = state == .longTitle ? "deploy@build-runner-eu-west-1.internal.example.com" : "andrey@devbox"
            owner.sidebar.updateSession(model)
            let root = try XCTUnwrap(owner.window.contentView?.superview)
            root.layoutSubtreeIfNeeded()
            owner.window.display()
            let title = owner.sidebar.sessionTitle
            let localTextX = title.convert(title.textOrigin, to: nil).x
            if remote {
                owner.sidebar.updateSession(model, identity: identity)
                root.layoutSubtreeIfNeeded()
                owner.window.display()
                XCTAssertEqual(title.convert(title.textOrigin, to: nil).x, localTextX, accuracy: 0.01)
            }
            delegate.showSessionMenu(in: owner)
            let panel = try XCTUnwrap(delegate.sessionMenuPanel)
            defer { delegate.closeSessionMenu(.moved) }
            XCTAssertEqual(panel.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]), appearance)
            panel.update(sessionMenuRows(place: remote ? .remote(identity) : .local, sessions: sessions, selected: sessions[0].id, elsewhere: remote ? [] : [sessions[1].id], allGroups: state == .open || state == .remote))
            panel.place(try XCTUnwrap(SessionMenuPanel.Anchor(title: owner.sidebar.sessionTitle, contentHeight: owner.window.contentLayoutRect.height)))
            XCTAssertEqual(owner.window.frame.maxY - panel.frame.maxY, 46, accuracy: 0.01)
            let titleHost = try XCTUnwrap(title.window)
            let textX = titleHost.convertToScreen(NSRect(origin: title.convert(title.textOrigin, to: nil), size: .zero)).minX
            XCTAssertEqual(panel.frame.minX, textX - 6, accuracy: 0.01)
            XCTAssertTrue(panel.hasShadow)
            if state != .longTitle {
                panel.orderFront(nil)
                let content = try XCTUnwrap(panel.contentView)
                let all = content.subviews.flatMap { [$0] + $0.subviews.flatMap { [$0] + $0.subviews.flatMap { [$0] + $0.subviews } } }
                if state == .pointed || state == .elsewhere {
                    let label = state == .pointed ? "notes" : "website"
                    let row = try XCTUnwrap(all.first { $0.accessibilityLabel() == label })
                    let event = try XCTUnwrap(NSEvent.mouseEvent(with: .mouseMoved, location: row.convert(NSPoint(x: 40, y: 13), to: nil), modifierFlags: [], timestamp: 0, windowNumber: panel.windowNumber, context: nil, eventNumber: 1, clickCount: 0, pressure: 0))
                    row.mouseMoved(with: event)
                    if state == .pointed {
                        let button = try XCTUnwrap(row.subviews.first)
                        button.mouseEntered(with: event)
                    }
                }
                if state == .create {
                    let button = try XCTUnwrap(all.first { $0.accessibilityLabel() == "New Session" })
                    button.mouseEntered(with: try XCTUnwrap(NSEvent.mouseEvent(with: .mouseMoved, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: panel.windowNumber, context: nil, eventNumber: 1, clickCount: 0, pressure: 0)))
                }
                content.display()
            }
            await mainQueueFence()
            let image = familyImage(of: root, hosts: state == .longTitle ? [] : [panel], extend: true)
            let record = ProcessInfo.processInfo.environment["KIDO_VISUAL_RECORD"] == "1"
            if let failure = verifySnapshot(of: image, as: .pixels, named: mode, record: record, testName: testName), !record || !failure.hasPrefix("Record mode is on.") { XCTFail(failure) }
        }
    }
}
