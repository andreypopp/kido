import AppKit
import KoModel
import SidebarFeed
import SnapshotTesting
import XCTest
@testable import Kido

@MainActor final class AllSessionsTests: VisualTestCase {
    private enum State { case standard, flatPane, flatHeadHover, flatRecentHover, remote, folded, longNames, recovering, needsUser, closed, many, locations, hover, connecting, failed, empty, remoteSelected, noLocations }
    private func render(_ state: State, file: StaticString = #filePath, testName: String = #function) async throws {
        let motion = WorkingDots.visualReduceMotion
        WorkingDots.visualReduceMotion = true
        defer { WorkingDots.visualReduceMotion = motion }
        let board = NSPasteboard(name: .init("all-session-visual-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let directory = try koServerDir()
        let config = directory + "/config.yaml"
        try "app: {sidebar: {sessions: all}}\n".write(toFile: config, atomically: true, encoding: .utf8)
        let runtime = try XCTUnwrap(GhosttyRuntime(configFile: config, pasteboard: board))
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        defer { owner.close() }
        owner.window.setContentSize(NSSize(width: 940, height: state == .locations || state == .remoteSelected ? 780 : 720))
        owner.sidebar.isCollapsed = false
        owner.sidebar.splitView.setPosition(300, ofDividerAt: 0)
        let instance = ServerInstance("visual")
        func node(_ id: UInt32, _ title: String, _ mark: KoSchema.Mark = .none_, window: UInt32? = nil, agent: Bool = false, message: String? = nil, records: [KoSchema.ProgramRecord] = []) -> SidebarFeed.Node {
            .item(fixtureItem(id, window: window, title, agent ? piLifecycle(mark == .running ? .running(.init()) : .idle(.init()), msg: message) : shellLifecycle(mark == .running ? .running(.init(fullscreen: false, origin: .command(.init(command: title, startedAt: fixtureSince)))) : mark == .failed ? shellExit(101, command: title) : .idle(.init())), records: records, mark: mark))
        }
        let records: [KoSchema.ProgramRecord] = [
            .working(.init(id: "lint", msg: "checking Rows.swift", promptable: true, title: "@lint")),
            .working(.init(id: "test", title: "make test")),
            .idle(.init(id: "docs", msg: "idle", title: "@docs")),
            .error(.init(id: "build", msg: "exit 101", title: "cargo build"))
        ]
        let base: [SidebarFeed.Node] = [
            node(0, "@ko", .running, agent: true, message: "reviewing the sidebar unit", records: records),
            .window(.init(id: WindowID(number: 1), children: [
                fixtureItem(1, window: 1, "@review", piLifecycle(msg: "running the visual tests"), mark: .running),
                fixtureItem(2, window: 1, "make verify", shellLifecycle(), mark: .running),
                fixtureItem(3, window: 1, "Terminal", shellLifecycle())])),
            node(4, "Terminal"),
            .window(.init(id: WindowID(number: 5), children: [
                fixtureItem(5, window: 5, "npm run dev", shellLifecycle(), mark: .running),
                fixtureItem(6, window: 5, "@docs", piLifecycle(msg: "waiting for your answer"), mark: .waiting)]))
        ]
        let web = [node(10, "npm run dev", .running), node(11, "@site", .waiting, agent: true, message: "waiting for your answer"), node(12, "Terminal")]
        let notes = [node(20, "nvim todo.md", .running)]
        let api: [SidebarFeed.Node] = [.window(.init(id: WindowID(number: 30), children: [
            fixtureItem(30, window: 30, "@api", piLifecycle(msg: "running the migration tests"), mark: .running),
            fixtureItem(31, window: 30, "psql", shellLifecycle(), mark: .running)])), node(32, "cargo build", .failed)]
        var names = state == .longNames ? ["payments-service-migration-2026", "customer-dashboard-v2-staging", "notes"] : ["kido", "website", "notes"]
        var nodes = [base, web, notes]
        var remote: Set<Int> = []
        if [State.remote, .recovering, .needsUser].contains(state) { names = ["kido", "api", "ingest"]; nodes = [base, api, notes]; remote = [1, 2] }
        if state == .folded { names = ["kido", "website", "api", "notes"]; nodes = [base, web, api, notes]; remote = [2] }
        if state == .longNames { remote = [1] }
        if state == .many { names = ["kido", "website", "api", "notes", "scratch"]; nodes = [base, web, api, notes, [node(40, "nvim todo.md", .running)]]; remote = [2] }
        let locationStates: Set<State> = [.locations, .flatRecentHover, .hover, .connecting, .failed, .empty, .remoteSelected]
        if locationStates.contains(state) { names = ["kido", "api", "ingest"]; nodes = [base, api, notes]; remote = [1, 2] }
        if state == .locations || state == .remoteSelected { names = ["kido", "website", "api", "ingest"]; nodes = [base, web, api, notes]; remote = [2, 3] }
        if [.connecting, .failed].contains(state) { names = ["kido", "api"]; nodes = [base, api]; remote = [1] }
        if state == .empty { names = ["kido"]; nodes = [base]; remote = [] }
        if [.flatPane, .flatHeadHover].contains(state) { names = ["kido", "web", "notes"] }
        if [.remote, .recovering, .needsUser, .hover].contains(state) {
            names = ["kido", "api"]; nodes = [[node(0, "@ko", .running, agent: true, message: "reviewing the sidebar unit"), node(4, "Terminal")], api]; remote = [1]
        }
        if state == .flatRecentHover {
            names = ["kido"]; nodes = [[node(0, "@ko", .running, agent: true, message: "reviewing the sidebar unit"), node(4, "Terminal")]]; remote = []
        }
        let selectedIndex = state == .remoteSelected ? 2 : 0
        let remoteID = UUID()
        let focus: UInt32 = state == .remoteSelected ? 30 : [.remote, .recovering, .needsUser, .hover, .flatRecentHover].contains(state) ? 0 : state == .folded ? 4 : 1
        var snapshot = Snapshot(clock: .init(now: fixtureSince, local: Int(clock_gettime_nsec_np(CLOCK_UPTIME_RAW))), client: .init(session: SessionID(number: UInt32(selectedIndex)), window: WindowID(number: focus), pane: PaneID(number: focus)), serverInstance: instance,
                                sessions: names.indices.map { .init(id: SessionID(number: UInt32($0)), name: names[$0], nodes: nodes[$0]) })
        snapshot.mapItems { item in
            let seconds: Int? = switch item.id.number { case 2: 368; case 5, 10: 2472; default: nil }
            if let seconds { item.pane.parent = PaneID(number: 0); item.pane.started = fixtureSince - seconds * 1_000_000_000 }
        }
        SidebarView.visualNow = fixtureSince
        defer { SidebarView.visualNow = nil }
        owner.testReceive(snapshot)
        let list = owner.sidebar.list
        list.captionDelay = 0
        let sections = names.indices.map { index -> SessionSection in
            let session = snapshot.sessions[index]
            let target = SessionMenuRow.Target(place: remote.contains(index) ? remoteID : owner.connection.id, instance: instance, session: session.id)
            return .init(target: target, name: names[index], place: remote.contains(index) ? .remote(state == .longNames ? "deploy@ahrefs-devbox-uk.internal" : "andrey@devbox") : .local,
                         presence: index == selectedIndex ? .selected : state == .longNames ? .elsewhere : .unshown, snapshot: snapshot,
                         scope: SidebarScope(session: session.id, presentation: index == selectedIndex ? .selected(window: snapshot.client.window, pane: snapshot.client) : .unselected, windows: session.nodes.map(\.window)),
                         projection: PaneProjection(snapshot))
        }
        let host = Host.remote("andrey@devbox")
        let recentHost = Host.remote("andrey@buildbox")
        let remoteSections = sections.filter { if case .remote = $0.place { true } else { false } }
        let localSections = sections.filter { if case .local = $0.place { true } else { false } }
        let header = LocationHeader(host: host, connection: remoteID, name: state == .longNames ? "deploy@ahrefs-devbox-uk.internal" : "andrey@devbox", state: state == .recovering ? .recovering : state == .needsUser ? .needsUser("Permission denied (publickey)") : .ready)
        let recent = RecentLocation(host: recentHost, name: "andrey@buildbox", state: state == .connecting ? .connecting : state == .failed ? .failed("Connection timed out") : .idle)
        var groups: [SidebarSection] = [.local(owner.connection.id, .ready, localSections)]
        if !remoteSections.isEmpty || state == .empty { groups.append(.location(header, remoteSections)) }
        if locationStates.contains(state) || state == .remote || state == .recovering || state == .needsUser {
            if state != .empty { groups.append(.recent(recent)) }
            if state != .flatRecentHover { groups.append(.recent(.init(host: .remote("ahrefs-devbox-uk"), name: "ahrefs-devbox-uk", state: .idle))) }
        }
        owner.sidebarContents = { _ in .all(groups) }
        list.show(.all(groups))
        if [.connecting, .failed].contains(state) { for section in remoteSections { list.toggleSession(section.target) } }
        if [.flatPane, .flatHeadHover].contains(state) { for section in sections.dropFirst() { list.toggleSession(section.target) } }
        if state == .locations || state == .remoteSelected, let website = sections.first(where: { $0.name == "website" }) { list.toggleSession(website.target) }
        for section in sections where state == .folded && section.target != sections[0].target || state == .longNames && section.name == "notes" { list.toggleSession(section.target) }
        let root = try XCTUnwrap(owner.window.contentView?.superview)
        for dark in [false, true] {
            runtime.previewTheme(dark ? "kido-dark" : "kido-light")
            runtime.flushTheme()
            try await drain(runtime)
            XCTAssertEqual(runtime.background.isDark, dark)
            owner.updateAppearance()
            XCTAssertEqual(owner.window.backgroundColor.isDark, dark)
            XCTAssertEqual(list.terminalDark, dark)
            owner.sidebar.isCollapsed = state == .closed
            if state == .closed {
                try await wait("all-session fixture sidebar is closed", within: 5) { owner.sidebar.isCollapsed && list.isHiddenOrHasHiddenAncestor && !owner.sidebar.sessionTitle.isHidden }
                XCTAssertFalse(owner.sidebar.tabs.entries.isEmpty)
            }
            owner.window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
            root.layoutSubtreeIfNeeded()
            list.layoutSubtreeIfNeeded()
            list.table.tile()
            if state == .many {
                XCTAssertEqual(list.table.visibleRect.minY, 0, accuracy: 0.5)
                XCTAssertTrue(list.table.visibleRect.contains(list.table.rect(ofRow: 0)))
            }
            if state == .standard || state == .flatHeadHover, let index = list.visualEntries.firstIndex(where: { $0.id == .session(sections[1].target) }),
               let header = list.table.view(atColumn: 0, row: index, makeIfNecessary: true) as? SessionHeaderCell,
               let event = NSEvent.enterExitEvent(with: .mouseEntered, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: owner.window.windowNumber, context: nil, eventNumber: 1, trackingNumber: 0, userData: nil) { header.mouseEntered(with: event); header.layoutSubtreeIfNeeded() }
            if [.hover, .empty, .flatRecentHover].contains(state) {
                for index in list.visualEntries.indices {
                    let id = list.visualEntries[index].id
                    guard id == .location(host) || [.hover, .flatRecentHover].contains(state) && id == .location(recentHost),
                          let cell = list.table.view(atColumn: 0, row: index, makeIfNecessary: true) as? LocationCell else { continue }
                    let point = cell.convert(NSPoint(x: cell.metrics.locationInset, y: cell.gap + cell.metrics.locationHeight / 2), to: nil)
                    let event = try XCTUnwrap(NSEvent.enterExitEvent(with: .mouseEntered, location: point, modifierFlags: [], timestamp: 0, windowNumber: owner.window.windowNumber, context: nil, eventNumber: 1, trackingNumber: 0, userData: nil))
                    cell.mouseEntered(with: event)
                    cell.layoutSubtreeIfNeeded()
                }
            }
            if state == .closed {
                let image = familyImage(of: root, in: NSRect(x: 0, y: root.bounds.maxY - 64, width: root.bounds.width, height: 64), hosts: [])
                checkSnapshot(file: file) { verifySnapshot(of: image, as: .pixels, named: dark ? "dark" : "light", record: $0, file: file, testName: testName) }
            } else {
                sidebarSnapshot(list, dark ? "dark" : "light", file: file, testName: testName)
            }
        }
    }
    func testLocationsDefault() async throws { try await render(.locations) }
    func testLocationsHover() async throws { try await render(.hover) }
    func testLocationsConnecting() async throws { try await render(.connecting) }
    func testLocationsFailed() async throws { try await render(.failed) }
    func testLocationsEmpty() async throws { try await render(.empty) }
    private func checkLocationMenus(connected: Bool) throws {
        let board = NSPasteboard(name: .init("location-menu-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        defer { owner.close() }
        let app = AppDelegate(runtime: runtime)
        let list = owner.sidebar.list
        list.frame = NSRect(x: 0, y: 0, width: 300, height: 300)
        let connection = UUID()
        let devbox = Host.remote("andrey@devbox"), buildbox = Host.remote("andrey@buildbox")
        let cases: [(SessionMenuRow.HeaderState, SessionMenuRow.HostState, String, Bool)] = connected
            ? [(.ready, .idle, "New Session", true), (.recovering, .idle, "Reconnect", true), (.needsUser("Denied"), .idle, "Reconnect", true)]
            : [(.ready, .idle, "Connect", true), (.ready, .connecting, "Connect", false), (.ready, .failed("Timed out"), "Reconnect", true)]
        for (state, recentState, title, enabled) in cases {
            let header = LocationHeader(host: devbox, connection: connection, name: "andrey@devbox", state: state)
            let recent = RecentLocation(host: buildbox, name: "andrey@buildbox", state: recentState)
            let expected: LocationCell.Content = connected ? .connected(header) : .recent(recent)
            var requests: [LocationCell.Content] = []
            list.locationMenu = {
                requests.append($0)
                return app.locationContextMenu($0, in: owner)
            }
            list.show(.all([.location(header, []), .recent(recent)]))
            list.layoutSubtreeIfNeeded()
            list.table.tile()
            let row = try XCTUnwrap(list.visualEntries.firstIndex { $0.id == .location(connected ? devbox : buildbox) })
            let cell = try XCTUnwrap(list.table.view(atColumn: 0, row: row, makeIfNecessary: true) as? LocationCell)
            let point = cell.convert(NSPoint(x: cell.metrics.locationInset, y: cell.gap + cell.metrics.locationHeight / 2), to: nil)
            let event = try XCTUnwrap(NSEvent.mouseEvent(with: .rightMouseDown, location: point, modifierFlags: [], timestamp: 0, windowNumber: owner.window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
            let menu = try XCTUnwrap(cell.menu(for: event))
            XCTAssertEqual(requests, [expected])
            XCTAssertFalse(menu.autoenablesItems)
            XCTAssertEqual(menu.items.map(\.title), [title, "", connected ? "Disconnect" : "Remove from Recent Hosts"])
            XCTAssertEqual(menu.items.map(\.isSeparatorItem), [false, true, false])
            XCTAssertEqual(menu.items[0].isEnabled, enabled)
            XCTAssertTrue(menu.items[2].isEnabled)
        }
    }
    func testLocationsConnectedMenu() throws { try checkLocationMenus(connected: true) }
    func testLocationsRecentMenu() throws { try checkLocationMenus(connected: false) }
    func testLocationsRemoteSelected() async throws { try await render(.remoteSelected) }
    func testLocationsNone() async throws { try await render(.noLocations) }
    func testFlatWithPane() async throws { try await render(.flatPane) }
    func testFlatHeadHover() async throws { try await render(.flatHeadHover) }
    func testFlatRecentHover() async throws { try await render(.flatRecentHover) }
    func testState1Default() async throws { try await render(.standard) }
    func testState2RemoteSessions() async throws { try await render(.remote) }
    func testState3FoldedSessions() async throws { try await render(.folded) }
    func testState4LongNamesOtherWindow() async throws { try await render(.longNames) }
    func testState7Recovering() async throws { try await render(.recovering) }
    func testState8NeedsUser() async throws { try await render(.needsUser) }
    func testState9SidebarClosed() async throws { try await render(.closed) }
    func testState10ManySessions() async throws { try await render(.many) }
}
