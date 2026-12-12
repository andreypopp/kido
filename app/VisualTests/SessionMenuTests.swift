import AppKit
import KoModel
import SidebarFeed
import SnapshotTesting
import XCTest
@testable import Kido

private func sessionMenuRows(place: SessionMenuRow.Place, sessions: [SessionNodes], selected: SessionID?, elsewhere: Set<SessionID>, allGroups: Bool = false, remoteState: SessionMenuRow.HeaderState = .ready, addedHost: Bool = false, recent: [SessionMenuRow.RecentHost] = []) -> [SessionMenuRow] {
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
            groups.append(.init(id: remote, place: .remote("andrey@devbox"), directory: snapshot([SessionNodes(id: SessionID(number: 0), name: "api", nodes: []), SessionNodes(id: SessionID(number: 1), name: "deploy", nodes: [])]), state: remoteState))
        } else {
            groups.insert(.init(id: local, place: .local, directory: snapshot(["kido", "website", "notes"].enumerated().map { SessionNodes(id: SessionID(number: UInt32($0.offset)), name: $0.element, nodes: []) })), at: 0)
        }
    }
    if addedHost {
        groups.append(.init(id: UUID(uuidString: "00000000-0000-0000-0000-000000000003")!, place: .remote("ci@build-vm"), directory: snapshot([.init(id: SessionID(number: 0), name: "main", nodes: []), .init(id: SessionID(number: 1), name: "nightly", nodes: [])])))
    }
    var marks = Set(elsewhere.map { SessionMenuRow.Target(place: id, instance: instance, session: $0) })
    if remoteState != .ready { marks.insert(.init(place: remote, instance: instance, session: SessionID(number: 1))) }
    return SidebarFeed.sessionMenuRows(groups: groups, selected: selected.map { .init(place: id, instance: instance, session: $0) }, elsewhere: marks, recent: recent)
}

@MainActor final class SessionMenuTests: VisualTestCase {
    func testConnectedEmptyPlaceOffersNewSession() throws {
        let owner = try XCTUnwrap(delegate.open(.remote("empty-host"), start: false))
        defer { delegate.closeSessionMenu(.moved); owner.close() }
        let model = KoModel(instance: "empty", layout: .init(layout: .init(sessions: []), revision: 0), now: 0,
                            outline: [], panes: [], runtimes: [], selection: .init())
        owner.connection.testReadyDirectory(model)
        XCTAssertNil(model.current)
        delegate.showSessionMenu(in: owner)
        let panel = try XCTUnwrap(delegate.sessionMenuPanel)
        let header = try XCTUnwrap(panel.visualRows.first { if case .header(let id, _, _) = $0 { return id == owner.connection.id }; return false })
        XCTAssertEqual(header, .header(owner.connection.id, .remote("empty-host"), .create))
    }

    func testTitleClickTogglesSessionMenu() async throws {
        let policy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.regular)
        defer { NSApp.setActivationPolicy(policy) }
        let owner = try XCTUnwrap(delegate.open(.local, start: false))
        defer { delegate.closeSessionMenu(.moved); owner.close() }
        owner.sidebar.updateSessionTitle("main", hostLabel: nil)
        if let screen = NSScreen.main { owner.window.setFrameOrigin(NSPoint(x: screen.visibleFrame.minX + 40, y: screen.visibleFrame.minY + 40)) }
        NSApp.activate(ignoringOtherApps: true)
        owner.window.makeKeyAndOrderFront(nil)
        try await wait("title owner key", within: 5) { NSApp.isActive && owner.window.isKeyWindow }
        let root = try XCTUnwrap(owner.window.contentView?.superview)
        func clickTitle() async throws {
        root.layoutSubtreeIfNeeded()
        owner.window.display()
        let title = owner.sidebar.sessionTitle
        let frame = title.convert(title.bounds, to: nil)
        let point = NSPoint(x: frame.midX, y: frame.midY)
        XCTAssertTrue(root.hitTest(root.convert(point, from: nil)) === title.superview)
        try click(window: owner.window, point: point)
        await mainQueueFence()
        }
        let other = try XCTUnwrap(delegate.open(.remote("inactive-title-\(UUID().uuidString)"), start: false))
        defer { other.close() }
        other.window.makeKeyAndOrderFront(nil)
        try await wait("other window key", within: 5) { other.window.isKeyWindow }
        XCTAssertFalse(delegate.sessionMenuIsOpen(in: owner.sidebar))
        try await clickTitle()
        XCTAssertNil(delegate.sessionMenuPanel, "first inactive-window click only activates")
        XCTAssertTrue(owner.window.isKeyWindow)
        for (index, opens) in [true, false, true].enumerated() {
            try await clickTitle()
            if opens {
                let panel = try XCTUnwrap(delegate.sessionMenuPanel, "title click \(index + 1) must open")
                panel.makeKeyAndOrderFront(nil)
                try await wait("session menu key", within: 5) { panel.isKeyWindow }
            } else {
                XCTAssertNil(delegate.sessionMenuPanel, "second title click must close without reopening")
            }
        }
        let title = owner.sidebar.sessionTitle
        let frame = title.convert(title.bounds, to: nil)
        let point = NSPoint(x: frame.midX, y: frame.midY)
        let dragged = NSPoint(x: point.x + 20, y: point.y)
        let moving = expectation(description: "menu-open title drag moves the window")
        let observer = NotificationCenter.default.addObserver(forName: NSWindow.didMoveNotification, object: owner.window, queue: .main) { _ in moving.fulfill() }
        defer { NotificationCenter.default.removeObserver(observer) }
        let down = try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDown, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: owner.window.windowNumber, context: nil, eventNumber: 4, clickCount: 1, pressure: 1))
        var drags = 0
        let dragWindow = try XCTUnwrap(owner.window as? OwnerWindow)
        dragWindow.visualDrag = { [weak window = owner.window] event in
            XCTAssertTrue(event === down)
            drags += 1
            if let window { window.setFrameOrigin(NSPoint(x: window.frame.minX + 20, y: window.frame.minY)) }
        }
        defer { dragWindow.visualDrag = nil }
        XCTAssertTrue(delegate.sessionMenuIsOpen(in: owner.sidebar))
        NSApp.sendEvent(down)
        let up = try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseUp, location: dragged, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: owner.window.windowNumber, context: nil, eventNumber: 6, clickCount: 1, pressure: 0))
        let drag = try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDragged, location: dragged, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: owner.window.windowNumber, context: nil, eventNumber: 5, clickCount: 1, pressure: 1))
        NSApp.postEvent(up, atStart: true)
        NSApp.sendEvent(drag)
        if let release = NSApp.nextEvent(matching: .leftMouseUp, until: Date(), inMode: .default, dequeue: true) { NSApp.sendEvent(release) }
        await fulfillment(of: [moving], timeout: 5)
        XCTAssertEqual(drags, 1, "the mouse gesture must reach NSWindow.performDrag once")
        XCTAssertNil(delegate.sessionMenuPanel, "title drag must close without reopening the menu")
    }

    func testShownSessionActivationFocusesWithoutOpeningAWindow() async throws {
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
        XCTAssertTrue(third === second)
        try await wait("requested selection") { second.navigation.session == target }
        XCTAssertTrue(second.connection === anchor.connection)
        let policy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.regular)
        defer { NSApp.setActivationPolicy(policy) }
        NSApp.activate(ignoringOtherApps: true)
        second.window.makeKeyAndOrderFront(nil)
        try await wait("second key", within: 5) { NSApp.isActive && second.window.isKeyWindow }
        anchor.window.makeKeyAndOrderFront(nil)
        try await wait("anchor key", within: 5) { anchor.window.isKeyWindow }
        delegate.showSessionMenu(in: anchor)
        try XCTUnwrap(delegate.sessionMenuPanel).activate(.session(.init(place: anchor.connection.id, instance: snapshot.serverInstance, session: target), newWindow: false))
        try await wait("the most recent matching window becomes key") { third.window.isKeyWindow }
        XCTAssertEqual(anchor.navigation.session, original)
        XCTAssertEqual(try anchor.testClient?.model().selection.session, original)
        XCTAssertEqual(try second.testClient?.model().selection.session, target)
        delegate.visualActivateSession(target, instance: snapshot.serverInstance, in: anchor, newWindow: false)
        try await wait("the remaining matching window becomes key") { second.window.isKeyWindow }
        let count = delegate.owners.count
        delegate.visualActivateSession(target, instance: snapshot.serverInstance, in: anchor, newWindow: true)
        XCTAssertEqual(delegate.owners.count, count)
        try await wait("the showing window stays key") { second.window.isKeyWindow }
        XCTAssertEqual(anchor.navigation.session, original)
        delegate.visualActivateSession(target, instance: ServerInstance("stale"), in: anchor, newWindow: true)
        XCTAssertEqual(delegate.owners.count, count)
        anchor.window.makeKeyAndOrderFront(nil)
        try await wait("anchor key for Option-Return") { anchor.window.isKeyWindow }
        delegate.showSessionMenu(in: anchor)
        let panel = try XCTUnwrap(delegate.sessionMenuPanel)
        panel.keyDown(with: try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 1, windowNumber: panel.windowNumber, context: nil, characters: "w", charactersIgnoringModifiers: "w", isARepeat: false, keyCode: 13)))
        panel.keyDown(with: try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .option, timestamp: 2, windowNumber: panel.windowNumber, context: nil, characters: "\r", charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36)))
        try await wait("Option-Return focuses the showing window") { second.window.isKeyWindow }
        XCTAssertEqual(delegate.owners.count, count)
        anchor.window.makeKeyAndOrderFront(nil)
        try await wait("anchor key for Option-click") { anchor.window.isKeyWindow }
        delegate.showSessionMenu(in: anchor)
        let clickPanel = try XCTUnwrap(delegate.sessionMenuPanel)
        clickPanel.orderFront(nil)
        let scroll = try XCTUnwrap(clickPanel.contentView?.subviews.first { $0 is NSScrollView } as? NSScrollView)
        let row = try XCTUnwrap(scroll.documentView?.subviews.first { $0.accessibilityLabel() == "work" } as? NSButton)
        XCTAssertTrue(row.accessibilityChildren()?.isEmpty == true)
        let mark = try XCTUnwrap(row.subviews.first as? NSImageView)
        XCTAssertEqual(mark.frame.midX, row.bounds.maxX - 14)
        XCTAssertNil(mark.toolTip)
        clickPanel.visualClickSession(.init(place: anchor.connection.id, instance: snapshot.serverInstance, session: target), modifiers: .option)
        try await wait("Option-click focuses the showing window") { second.window.isKeyWindow }
        XCTAssertEqual(delegate.owners.count, count)
        anchor.window.makeKeyAndOrderFront(nil)
        try await wait("anchor key for its own session") { anchor.window.isKeyWindow }
        delegate.showSessionMenu(in: anchor)
        let ownPanel = try XCTUnwrap(delegate.sessionMenuPanel)
        ownPanel.keyDown(with: try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .option, timestamp: 5, windowNumber: ownPanel.windowNumber, context: nil, characters: "\r", charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36)))
        XCTAssertNil(delegate.sessionMenuPanel)
        delegate.visualActivateSession(original, instance: snapshot.serverInstance, in: anchor, newWindow: true)
        XCTAssertEqual(delegate.owners.count, count)
        XCTAssertTrue(anchor.window.isKeyWindow)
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
        let group = try XCTUnwrap(scroll.documentView)
        XCTAssertGreaterThan(group.frame.height, scroll.contentSize.height)
        let header = try XCTUnwrap(group.subviews.first)
        let label = try XCTUnwrap(header.subviews.compactMap { $0 as? NSTextField }.first)
        let button = try XCTUnwrap(header.subviews.compactMap { $0 as? NSButton }.first)
        let imageRect = try XCTUnwrap(button.cell as? NSButtonCell).imageRect(forBounds: button.bounds)
        let font = try XCTUnwrap(label.font)
        let image = try XCTUnwrap(button.image)
        let glyphCenter = button.frame.minY + imageRect.maxY - image.alignmentRect.midY * imageRect.height / image.size.height
        XCTAssertEqual(glyphCenter, label.frame.minY + label.firstBaselineOffsetFromTop - font.capHeight / 2, accuracy: 0.01)
        XCTAssertEqual(button.frame.size, NSSize(width: 22, height: 20))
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
            case .connectRemote: actions.append("connect")
            case .host(let key): actions.append(key)
            case .reconnect: actions.append("reconnect")
            case .disconnect: actions.append("disconnect")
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
        XCTAssertEqual(panel.visualSelectedIndex, 35)
        try key(36, "\r", [], 41)
        XCTAssertEqual(actions.last, "close")
        try key(53, "", [], 42)
        XCTAssertTrue(dismissed)
        panel.update(sessionMenuRows(place: .local, sessions: [], selected: nil, elsewhere: []))
        actions = []
        try key(125, "", [], 43)
        try key(36, "\r", [], 44)
        XCTAssertEqual(actions, ["connect"])
        panel.update(sessionMenuRows(place: .local, sessions: [], selected: nil, elsewhere: [], recent: [
            .init(key: "ssh:build-vm", name: "Build-vm", state: .connecting),
            .init(key: "ssh:staging", name: "staging", state: .failed("Connection timed out"))
        ]))
        try key(11, "b", [], 46)
        XCTAssertEqual(panel.visualSelectedIndex, 2)
        try key(36, "\r", [], 46.1)
        XCTAssertEqual(actions.last, "ssh:build-vm")
        try key(126, "", [], 46.2)
        XCTAssertEqual(panel.visualSelectedIndex, 2)
        panel.update(sessionMenuRows(place: .local, sessions: [], selected: nil, elsewhere: [], recent: [
            .init(key: "ssh:build-vm", name: "Build-vm", state: .failed("Connection timed out")),
            .init(key: "ssh:staging", name: "staging", state: .idle)
        ]))
        XCTAssertEqual(panel.visualSelectedIndex, 2)
        try key(125, "", [], 47)
        XCTAssertEqual(panel.visualSelectedIndex, 3)
        try key(36, "\r", [], 47.1)
        XCTAssertEqual(actions.last, "ssh:staging")
        try key(125, "", [], 48)
        try key(125, "", [], 49)
        XCTAssertEqual(panel.visualSelectedIndex, 4)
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
    func testState4ConnectingHost() async throws { try await snapshot(.connectingHost) }
    func testState5ConnectedHost() async throws { try await snapshot(.connectedHost) }
    func testState6FailedHost() async throws { try await snapshot(.failedHost) }
    func testState10RecoveringHost() async throws { try await snapshot(.recoveringHost) }
    func testState11NeedsUserHost() async throws { try await snapshot(.needsUserHost) }
    func testState7NewSession() async throws { try await snapshot(.create) }
    func testState8RemoteTitle() async throws { try await snapshot(.remote) }
    func testState9LongRemoteTitle() async throws { try await snapshot(.longTitle) }

    private enum State { case open, pointed, elsewhere, create, remote, longTitle, connectingHost, connectedHost, failedHost, recoveringHost, needsUserHost }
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
                owner.sidebar.updateSession(model, hostLabel: identity)
                root.layoutSubtreeIfNeeded()
                owner.window.display()
                XCTAssertEqual(title.convert(title.textOrigin, to: nil).x, localTextX, accuracy: 0.01)
                XCTAssertEqual(title.font?.pointSize, 16)
                XCTAssertEqual(title.frame.height, 36)
                let name = try XCTUnwrap(title.cell).titleRect(forBounds: title.bounds)
                let chevron = try XCTUnwrap(title.cell).imageRect(forBounds: title.bounds)
                XCTAssertEqual(name.height, 22)
                XCTAssertEqual(chevron.minX - name.maxX, 4, accuracy: 0.01)
                XCTAssertEqual(chevron.maxY, name.minY + (title.font?.ascender ?? 0), accuracy: 0.01)
            }
            delegate.showSessionMenu(in: owner)
            let panel = try XCTUnwrap(delegate.sessionMenuPanel)
            defer { delegate.closeSessionMenu(.moved) }
            XCTAssertEqual(panel.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]), appearance)
            let hostState: SessionMenuRow.HostState = state == .connectingHost ? .connecting : state == .failedHost ? .failed("ssh: connect to host build-vm port 22: Operation timed out") : .idle
            let recent: [SessionMenuRow.RecentHost] = (state == .connectedHost ? [] : [.init(key: "ssh:build-vm", name: "build-vm", state: hostState)]) + [.init(key: "ssh:staging", name: "root@staging", state: .idle)]
            let newState = [.connectingHost, .connectedHost, .failedHost, .recoveringHost, .needsUserHost].contains(state)
            panel.update(sessionMenuRows(place: remote ? .remote(identity) : .local, sessions: sessions, selected: sessions[0].id, elsewhere: remote ? [] : [sessions[1].id], allGroups: state == .open || state == .remote || newState, remoteState: state == .recoveringHost ? .recovering : state == .needsUserHost ? .needsUser("andrey@devbox refused this Mac's identity") : .ready, addedHost: state == .connectedHost, recent: newState || state == .open || state == .remote ? recent : []))
            panel.place(try XCTUnwrap(SessionMenuPanel.Anchor(title: owner.sidebar.sessionTitle, contentHeight: owner.window.contentLayoutRect.height)))
            XCTAssertEqual(owner.window.frame.maxY - panel.frame.maxY, 46, accuracy: 0.01)
            let titleHost = try XCTUnwrap(title.window)
            let textX = titleHost.convertToScreen(NSRect(origin: title.convert(title.textOrigin, to: nil), size: .zero)).minX
            XCTAssertEqual(panel.frame.minX, textX - 6, accuracy: 0.01)
            XCTAssertTrue(panel.hasShadow)
            if state != .longTitle {
                panel.orderFront(nil)
                let content = try XCTUnwrap(panel.contentView)
                var all: [NSView] = []
                var pending = content.subviews
                while let view = pending.popLast() {
                    all.append(view)
                    pending.append(contentsOf: view.subviews)
                }
                if state == .pointed || state == .elsewhere || state == .connectedHost {
                    let label = state == .connectedHost ? "main" : state == .pointed ? "notes" : "website"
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
