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
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        defer { owner.close() }
        owner.sidebar.filter = .all
        owner.window.setContentSize(NSSize(width: 940, height: state == .locations || state == .remoteSelected ? 780 : 720))
        owner.sidebar.isCollapsed = false
        owner.sidebar.splitView.setPosition(300, ofDividerAt: 0)
        let instance = ServerInstance("visual")
        func node(_ id: UInt32, _ title: String, _ mark: KoSchema.Mark = .none_, window: UInt32? = nil, agent: Bool = false, message: String? = nil, records: [KoSchema.ProgramRecord] = []) -> SidebarFeed.Node {
            fixtureNode(id, window: window, title, agent ? piLifecycle(mark == .running ? .running(.init()) : .idle(.init()), msg: message) : shellLifecycle(mark == .running ? .running(.init(fullscreen: false, origin: .command(.init(command: title, startedAt: fixtureSince)))) : mark == .failed ? shellExit(101, command: title) : .idle(.init())), records: records, mark: mark)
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
                fixtureItem(1, "@review", piLifecycle(msg: "running the visual tests"), mark: .running),
                fixtureItem(2, "make verify", shellLifecycle(), mark: .running),
                fixtureItem(3, "Terminal", shellLifecycle())])),
            node(4, "Terminal"),
            .window(.init(id: WindowID(number: 5), children: [
                fixtureItem(5, "npm run dev", shellLifecycle(), mark: .running),
                fixtureItem(6, "@docs", piLifecycle(msg: "waiting for your answer"), mark: .waiting)]))
        ]
        let web = [node(10, "npm run dev", .running), node(11, "@site", .waiting, agent: true, message: "waiting for your answer"), node(12, "Terminal")]
        let notes = [node(20, "nvim todo.md", .running)]
        let api: [SidebarFeed.Node] = [.window(.init(id: WindowID(number: 30), children: [
            fixtureItem(30, "@api", piLifecycle(msg: "running the migration tests"), mark: .running),
            fixtureItem(31, "psql", shellLifecycle(), mark: .running)])), node(32, "cargo build", .failed)]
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
        owner.sidebarContents = { _ in .sections(groups) }
        list.show(.sections(groups))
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
    func testFilterControlStates() async throws {
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let app = AppDelegate(runtime: runtime)
        let owner = try XCTUnwrap(app.open(.local, start: false))
        defer { owner.close() }
        let sidebar = owner.sidebar
        let list = sidebar.list
        let filter = list.visualFilterControl
        sidebar.isCollapsed = false
        owner.window.setContentSize(NSSize(width: 940, height: 560))
        sidebar.splitView.setPosition(256, ofDividerAt: 0)

        let root = try XCTUnwrap(owner.window.contentView?.superview)
        let local = owner.connection.id, remote = UUID()
        let nodes = (1...35).map { fixtureNode(UInt32($0), "Terminal \($0)", shellLifecycle()) }
        let snapshot = fixtureSnapshot(window: 1, pane: 1, [("work", nodes)])
        let target = SessionMenuRow.Target(place: local, instance: snapshot.serverInstance, session: snapshot.client.session)
        let scope = try XCTUnwrap(fixtureScope(snapshot))
        let current = SidebarContent.Current(target: target, snapshot: snapshot, scope: scope, projection: PaneProjection(snapshot))
        let terminal = NSTextView()
        sidebar.focusTerminal = { [weak owner] in owner?.window.makeFirstResponder(terminal) }
        sidebar.content.addSubview(terminal)
        let section = SessionSection(target: target, name: "work", place: .local, presence: .selected, snapshot: snapshot, scope: scope, projection: PaneProjection(snapshot))
        let remoteTarget = SessionMenuRow.Target(place: remote, instance: snapshot.serverInstance, session: target.session)
        let remoteSection = SessionSection(target: remoteTarget, name: "build", place: .remote("devbox"), content: .closed)
        let localPreview = fixtureSnapshot(window: 1, pane: 1, [("work", [
            fixtureNode(1, "review", piLifecycle(), mark: .running),
            fixtureNode(2, "Terminal", shellLifecycle()),
        ])])
        let previewSection = SessionSection(target: target, name: "work", place: .local, presence: .selected, snapshot: localPreview,
                                            scope: try XCTUnwrap(fixtureScope(localPreview)), projection: PaneProjection(localPreview))
        let notes = SessionSection(target: .init(place: local, instance: snapshot.serverInstance, session: SessionID(number: 7)), name: "notes", place: .local, content: .closed)
        let remotePreview = fixtureSnapshot(window: 1, pane: 1, [("build", [
            fixtureNode(1, "make test", shellLifecycle(.running(.init(fullscreen: false, origin: .command(.init(command: "make test", startedAt: fixtureSince))))), mark: .running),
            fixtureNode(2, "Terminal", shellLifecycle()),
        ])])
        let remoteBuild = SessionSection(target: remoteTarget, name: "build", place: .remote("devbox"), presence: .selected, snapshot: remotePreview,
                                         scope: try XCTUnwrap(fixtureScope(remotePreview)), projection: PaneProjection(remotePreview))
        let remoteDocs = SessionSection(target: .init(place: remote, instance: snapshot.serverInstance, session: SessionID(number: 7)), name: "docs", place: .remote("devbox"), content: .closed)
        let header = LocationHeader(host: .remote("devbox"), connection: remote, name: "devbox", state: .ready)
        let recent = RecentLocation(host: .remote("recent"), name: "recent", state: .idle)
        let localGroup = SidebarSection.local(local, .ready, [section])
        let remoteGroup = SidebarSection.location(header, [remoteSection])
        let footer = list.runtimeSection
        let collapsed = footer.collapsed
        defer { footer.collapsed = collapsed }
        footer.rows = [.init(runtime: .init(kind: .ssh, name: "devbox", source: .config, state: .up), panes: 2, stopping: false)]
        func key(_ code: UInt16) throws {
            let event = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: owner.window.windowNumber, context: nil,
                                                       characters: "", charactersIgnoringModifiers: "", isARepeat: false, keyCode: code))
            owner.window.firstResponder?.keyDown(with: event)
        }
        let view = try XCTUnwrap(app.mainMenu().items.first { $0.title == "View" }?.submenu)
        let show = view.items.filter { $0.action == #selector(AppDelegate.chooseSidebarFilter(_:)) }
        XCTAssertEqual(show.map(\.title), ["Show Windows from the Current Session", "Show Windows from the Current Location", "Show All Windows"])
        XCTAssertTrue(show.allSatisfy { $0.keyEquivalent.isEmpty && $0.target === app })
        XCTAssertEqual(view.items.firstIndex { $0.action == #selector(AppDelegate.chooseSidebarFilter(_:)) }, 3)
        let commands = PaletteEntry.commands(view, owner: nil, responder: nil).filter { show.map(\.title).contains($0.title) }
        XCTAssertEqual(commands.map(\.title), show.map(\.title))
        XCTAssertEqual(commands.indices.filter { index in commands[..<index].contains { $0.id == commands[index].id } }, [])

        for dark in [false, true] {
            let color = dark ? "dark" : "light"
            runtime.previewTheme(dark ? "kido-dark" : "kido-light")
            runtime.flushTheme()
            try await drain(runtime)
            owner.updateAppearance()
            owner.window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
            func image(_ state: String) throws {
                root.layoutSubtreeIfNeeded()
                list.layoutSubtreeIfNeeded()
                list.displayIfNeeded()
                let bitmap = try XCTUnwrap(list.bitmapImageRepForCachingDisplay(in: list.bounds))
                list.cacheDisplay(in: list.bounds, to: bitmap)
                let scale = CGFloat(bitmap.pixelsWide) / list.bounds.width
                let ys = Int((filter.frame.midY - 6) * scale)..<Int((filter.frame.midY + 6) * scale)
                let ink = (Int(28 * scale)..<Int(50 * scale)).first { x in
                    ys.contains { y in
                        guard let pixel = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB),
                              let paper = bitmap.colorAt(x: Int(28 * scale), y: y)?.usingColorSpace(.deviceRGB) else { return false }
                        return abs(pixel.brightnessComponent - paper.brightnessComponent) > 0.12
                    }
                }
                XCTAssertEqual(CGFloat(try XCTUnwrap(ink)) / scale, 32.5, accuracy: 0.5)
                let name = "\(color)-\(state)"
                checkSnapshot { record in
                    withSnapshotTesting(record: record ? .all : .never) {
                        verifySnapshot(of: list, as: .pixels, named: name, testName: "filter-control")
                    }
                }
            }
            view.performActionForItem(at: 3)
            list.show(.current(current))
            footer.collapsed = false
            try image("session-runtimes-open")
            XCTAssertEqual(list.bounds.width, 256, accuracy: 0.5)
            XCTAssertEqual(footer.frame.maxY, filter.frame.minY)
            XCTAssertEqual(filter.frame.maxY, list.bounds.maxY)
            footer.collapsed = true
            try image("session-runtimes-closed")
            XCTAssertEqual(footer.frame.maxY, filter.frame.minY)

            Sidebar.grantFocus(in: owner.window) { list.focus() }
            list.table.selectRowIndexes([list.table.numberOfRows - 1], byExtendingSelection: false)
            try key(125)
            XCTAssertEqual(footer.selection, .header)
            try key(125)
            XCTAssertTrue(owner.window.firstResponder === filter)
            try key(126)
            XCTAssertEqual(footer.selection, .header)
            footer.collapsed = false
            try key(125)
            XCTAssertEqual(footer.selection, .runtime(footer.rows[0].runtime.key))
            try key(125)
            XCTAssertTrue(owner.window.firstResponder === filter)
            try key(126)
            XCTAssertEqual(footer.selection, .runtime(footer.rows[0].runtime.key))
            try key(125)
            try image("keyboard")
            try checkFilterMenuTracking(filter, window: owner.window)
            XCTAssertTrue(owner.window.firstResponder === filter)
            XCTAssertEqual(app.sidebarFilter, .session)
            try key(53)
            XCTAssertFalse(list.containsFocus)

            list.table.scrollRowToVisible(list.table.numberOfRows - 1)
            XCTAssertFalse(list.table.visibleRect.intersects(list.table.rect(ofRow: 0)))
            let targetBefore = list.visualTarget
            let clientBefore = list.position
            app.chooseSidebarFilter(show[2])
            list.show(.sections([localGroup, remoteGroup, .recent(recent)]))
            XCTAssertEqual(list.visualTarget, targetBefore)
            XCTAssertEqual(list.position, clientBefore)
            try image("all")
            XCTAssertEqual(list.visualRows.first?.focused, true)
            XCTAssertTrue(list.table.visibleRect.contains(list.table.rect(ofRow: 1)))
            XCTAssertTrue(footer.isHidden)
            let scroll = list.visualScroll
            list.table.scrollRowToVisible(list.table.numberOfRows - 1)
            let clip = scroll.contentView
            let endBounds = clip.constrainBoundsRect(NSRect(x: 0, y: list.table.frame.height, width: clip.bounds.width, height: clip.bounds.height))
            clip.scroll(to: endBounds.origin)
            scroll.reflectScrolledClipView(scroll.contentView)
            let end = list.table.rect(ofRow: list.table.numberOfRows - 1).maxY
            let lastBottom = list.table.convert(NSPoint(x: 0, y: end), to: list).y
            XCTAssertEqual(filter.frame.minY - lastBottom, 8, accuracy: 0.5)
            try image("scroll-end")

            let menu = list.visualFilterMenu()
            XCTAssertEqual(menu.items.map(\.title), show.map(\.title))
            XCTAssertEqual(menu.items.map(\.state), [.off, .off, .on])
            menu.performActionForItem(at: 1)
            XCTAssertEqual(app.sidebarFilter, .location)
            for item in show { XCTAssertTrue(app.validateMenuItem(item)) }
            XCTAssertEqual(show.map(\.state), [.off, .on, .off])
            await mainQueueFence()
            list.show(.sections([remoteGroup]))
            try image("location")
            XCTAssertEqual(list.table.rows(in: list.table.visibleRect), NSRange(location: 0, length: 2))
            list.show(.sections([.local(local, .ready, [previewSection, notes])]))
            XCTAssertEqual(list.visualEntries.last, .newSession(local))
            try image("location-local")
            let remotePreviewGroup = SidebarSection.location(header, [remoteBuild, remoteDocs])
            sidebar.filter = .all
            list.show(.sections([localGroup, remotePreviewGroup]))
            list.table.scrollRowToVisible(list.table.numberOfRows - 1)
            XCTAssertGreaterThan(scroll.contentView.bounds.minY, 500)
            let remoteClient = list.position
            sidebar.filter = .location
            list.show(.sections([remotePreviewGroup]))
            XCTAssertEqual(list.visualTarget, remoteTarget)
            XCTAssertEqual(list.position, remoteClient)
            XCTAssertEqual(list.visualEntries.first?.id, .location(header.host))
            try image("location-remote")
            XCTAssertTrue(list.table.visibleRect.contains(list.table.rect(ofRow: 2)))
            let first = try XCTUnwrap(list.table.view(atColumn: 0, row: 0, makeIfNecessary: true) as? LocationCell)
            XCTAssertEqual(first.gap, 0)
            XCTAssertFalse(first.hasSeparator)
            let hover = try XCTUnwrap(NSEvent.enterExitEvent(with: .mouseEntered, location: filter.convert(NSPoint(x: 30, y: 15), to: nil), modifierFlags: [], timestamp: 0,
                                                            windowNumber: owner.window.windowNumber, context: nil, eventNumber: 1, trackingNumber: 0, userData: nil))
            filter.mouseEntered(with: hover)
            try image("hover")
            filter.mouseExited(with: hover)

            Sidebar.grantFocus(in: owner.window) { list.focus() }
            let last = list.table.numberOfRows - 1
            list.table.selectRowIndexes([last], byExtendingSelection: false)
            try key(125)
            XCTAssertTrue(owner.window.firstResponder === filter)
            try key(126)
            XCTAssertEqual(list.table.selectedRow, last)
            sidebar.isCollapsed = true
            sidebar.focusSidebar(nil)
            XCTAssertTrue(sidebar.isFloating)
            list.table.keyboardSelection = false
            try image("floating")
            XCTAssertFalse((list.table.view(atColumn: 0, row: 0, makeIfNecessary: true) as? LocationCell)?.hasSeparator ?? true)
            sidebar.dismissFloating()
            sidebar.isCollapsed = false
        }
    }

    private var filterEscapeEvent: NSEvent?
    private var trackedMenu: NSMenu?
    private var escapeTimer: Timer?
    private var trackingTimedOut = false

    @objc private func filterMenuBegan(_ note: Notification) {
        guard trackedMenu == nil, let menu = note.object as? NSMenu else { return }
        trackedMenu = menu
        let timer = Timer(timeInterval: 0, target: self, selector: #selector(escapeFilterMenu), userInfo: nil, repeats: false)
        escapeTimer = timer
        RunLoop.main.add(timer, forMode: .eventTracking)
    }

    @objc private func escapeFilterMenu() {
        if let filterEscapeEvent { NSApp.postEvent(filterEscapeEvent, atStart: true) }
    }

    @objc private func cancelFilterMenu() {
        trackingTimedOut = true
        if let trackedMenu { trackedMenu.cancelTracking() }
        else { escapeFilterMenu() }
    }

    private func checkFilterMenuTracking(_ control: NSView, window: NSWindow) throws {
        let policy = NSApp.activationPolicy()
        let frame = window.frame
        let appearance = NSApp.appearance
        let wasActive = NSApp.isActive
        defer {
            window.orderOut(nil)
            if !wasActive { NSApp.deactivate() }
            window.setFrame(frame, display: false)
            NSApp.appearance = appearance
            NSApp.setActivationPolicy(policy)
        }
        let screen = try XCTUnwrap(NSScreen.screens.first)
        window.setFrameOrigin(NSPoint(x: screen.visibleFrame.minX + 30, y: screen.visibleFrame.minY + 40))
        NSApp.appearance = window.appearance
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        let event = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
                                                  windowNumber: window.windowNumber, context: nil, characters: "\u{1B}", charactersIgnoringModifiers: "\u{1B}", isARepeat: false, keyCode: 53))
        let open = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
                                                 windowNumber: window.windowNumber, context: nil, characters: "\r", charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36))
        filterEscapeEvent = event
        NotificationCenter.default.addObserver(self, selector: #selector(filterMenuBegan(_:)), name: NSMenu.didBeginTrackingNotification, object: nil)
        let watchdog = Timer(timeInterval: 5, target: self, selector: #selector(cancelFilterMenu), userInfo: nil, repeats: false)
        RunLoop.main.add(watchdog, forMode: .eventTracking)
        defer {
            NotificationCenter.default.removeObserver(self, name: NSMenu.didBeginTrackingNotification, object: nil)
            watchdog.invalidate()
            escapeTimer?.invalidate()
            escapeTimer = nil
            trackedMenu = nil
            filterEscapeEvent = nil
            trackingTimedOut = false
        }
        control.keyDown(with: open)
        XCTAssertTrue(trackedMenu?.items.first?.target === control)
        XCTAssertFalse(trackingTimedOut, "Escape did not dismiss the menu")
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
            list.show(.sections([.location(header, []), .recent(recent)]))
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
