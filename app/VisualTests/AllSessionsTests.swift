import AppKit
import KoModel
import SidebarFeed
import SnapshotTesting
import XCTest
@testable import Kido

@MainActor final class AllSessionsTests: VisualTestCase {
    private enum State { case standard, remote, folded, longNames, recovering, needsUser, closed, many }
    private func render(_ state: State, file: StaticString = #filePath, testName: String = #function) async throws {
        let board = NSPasteboard(name: .init("all-session-visual-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let directory = try koServerDir()
        let config = directory + "/config.yaml"
        try "app: {sidebar: {sessions: all}}\n".write(toFile: config, atomically: true, encoding: .utf8)
        let runtime = try XCTUnwrap(GhosttyRuntime(configFile: config, pasteboard: board))
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        defer { owner.close() }
        owner.window.setContentSize(NSSize(width: 940, height: 720))
        owner.sidebar.isCollapsed = false
        owner.sidebar.splitView.setPosition(300, ofDividerAt: 0)
        let instance = ServerInstance("visual")
        func node(_ id: UInt32, _ title: String, _ mark: KoSchema.Mark = .none_, window: UInt32? = nil, agent: Bool = false, message: String? = nil, records: [KoSchema.ProgramRecord] = []) -> SidebarFeed.Node {
            .item(fixtureItem(id, window: window, title, agent ? piLifecycle(msg: message) : shellLifecycle(), records: records, mark: mark))
        }
        let records: [KoSchema.ProgramRecord] = [
            .working(.init(id: "lint", msg: "checking Rows.swift", title: "@lint")),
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
        let focus: UInt32 = state == .folded ? 4 : 1
        var snapshot = Snapshot(clock: .init(now: fixtureSince, local: Int(clock_gettime_nsec_np(CLOCK_UPTIME_RAW))), client: .init(session: SessionID(number: 0), window: WindowID(number: focus), pane: PaneID(number: focus)), serverInstance: instance,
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
            let target = SessionMenuRow.Target(place: owner.connection.id, instance: instance, session: session.id)
            let availability: SessionMenuRow.HeaderState = remote.contains(index) && state == .recovering ? .recovering : remote.contains(index) && state == .needsUser ? .needsUser("Permission denied (publickey)") : .ready
            return .init(target: target, name: names[index], place: remote.contains(index) ? .remote(state == .longNames ? "deploy@ahrefs-devbox-uk.internal" : "andrey@devbox") : .local,
                         presence: index == 0 ? .selected : state == .longNames ? .elsewhere : .unshown, availability: availability, snapshot: snapshot,
                         scope: SidebarScope(session: session.id, presentation: index == 0 ? .selected(window: snapshot.client.window, pane: snapshot.client) : .unselected, windows: session.nodes.map(\.window)),
                         projection: PaneProjection(snapshot))
        }
        owner.sidebarContents = { _ in .all(sections) }
        list.show(.all(sections))
        for section in sections where state == .folded && section.target != sections[0].target || state == .needsUser && section.target != sections[0].target || state == .longNames && section.name == "notes" { list.toggleSession(section.target) }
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
            if state == .standard, let index = list.visualEntries.firstIndex(where: { $0.id == .session(sections[1].target) }),
               let header = list.table.view(atColumn: 0, row: index, makeIfNecessary: true) as? SessionHeaderCell,
               let event = NSEvent.enterExitEvent(with: .mouseEntered, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: owner.window.windowNumber, context: nil, eventNumber: 1, trackingNumber: 0, userData: nil) { header.mouseEntered(with: event); header.layoutSubtreeIfNeeded() }
            let width: CGFloat = state == .closed ? root.bounds.width : list.convert(list.bounds, to: root).maxX
            let image = familyImage(of: root, in: NSRect(x: 0, y: state == .closed ? root.bounds.maxY - 64 : 0, width: width, height: state == .closed ? 64 : root.bounds.height), hosts: [])
            checkSnapshot(file: file) { verifySnapshot(of: image, as: .pixels, named: dark ? "dark" : "light", record: $0, file: file, testName: testName) }
        }
    }
    func testState1Default() async throws { try await render(.standard) }
    func testState2RemoteSessions() async throws { try await render(.remote) }
    func testState3FoldedSessions() async throws { try await render(.folded) }
    func testState4LongNamesOtherWindow() async throws { try await render(.longNames) }
    func testState7Recovering() async throws { try await render(.recovering) }
    func testState8NeedsUser() async throws { try await render(.needsUser) }
    func testState9SidebarClosed() async throws { try await render(.closed) }
    func testState10ManySessions() async throws { try await render(.many) }
}
