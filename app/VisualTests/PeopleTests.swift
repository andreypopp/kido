import AppKit
import KoModel
import SidebarFeed
import SnapshotTesting
import XCTest
@testable import Kido

private func mark(_ login: String, _ short: String, _ long: String) -> PersonMark {
    PersonMark(login: login, short: short, long: long, devices: ["\(login)-mac"])
}

private let ana = mark("ana", "Ana", "Ana Lind")
private let four = [ana, mark("bo", "Bo", "Bo Berg"), mark("cy", "Cy", "Cy Dahl"), mark("katarzyna", "Katarzyna", "Katarzyna Nowak")]
private let clash = [mark("al", "Ana Lind", "Ana Lind"), mark("ab", "Ana Berg", "Ana Berg")]

private func row(_ mark: PersonMark, _ place: String) -> PeopleSection.Row {
    .init(login: mark.login, name: mark.long, place: place, tooltip: mark.tooltip, reachable: !place.isEmpty)
}

@MainActor final class PeopleTests: AppWindowCase {
    private let runtimes = [KoSchema.ClientRuntime(kind: .ssh, name: "buildbox", source: .config, state: .up)]

    private func keepFolds() {
        for key in ["peopleCollapsed", "runtimesCollapsed"] {
            let original = UserDefaults.standard.object(forKey: key)
            addTeardownBlock {
                if let original { UserDefaults.standard.set(original, forKey: key) } else { UserDefaults.standard.removeObject(forKey: key) }
            }
        }
    }

    private func theme(dark: Bool) -> Chrome.Theme {
        func gray(_ light: (CGFloat, CGFloat, CGFloat), _ night: CGFloat) -> NSColor {
            dark ? NSColor(srgbRed: night, green: night, blue: night, alpha: 1) : NSColor(srgbRed: light.0, green: light.1, blue: light.2, alpha: 1)
        }
        return Chrome.Theme(background: gray((1, 0.976, 0.925), 0.09), foreground: gray((0.26, 0.26, 0.26), 0.79), palette: Array(repeating: .systemBlue, count: 6))
    }

    private func sidebar(dark: Bool, width: CGFloat = 292) throws -> (NSWindow, SidebarView) {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: width, height: 420), styleMask: [.titled, .fullSizeContentView], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.colorSpace = .displayP3
        window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
        addTeardownBlock { @MainActor in window.close() }
        let list = SidebarView(metrics: SidebarMetrics(try AppConfig.defaults().config.app.sidebar))
        list.captionDelay = 0
        list.terminalDark = dark
        window.contentView = list
        list.theme = theme(dark: dark)
        list.wantsLayer = true
        list.layer?.backgroundColor = (dark ? NSColor(srgbRed: 0.137, green: 0.137, blue: 0.137, alpha: 1) : NSColor(srgbRed: 0.95, green: 0.928, blue: 0.879, alpha: 1)).cgColor
        return (window, list)
    }

    private func tree(_ people: [PersonMark], at panes: Set<UInt32> = [2]) -> Snapshot {
        var snapshot = fixtureSnapshot(window: 1, pane: 1, [("main", [
            .window(.init(id: WindowID(number: 1), children: [
                fixtureItem(1, "make verify", shellLifecycle(.running(.init(fullscreen: false, origin: .command(.init(command: "make verify", startedAt: fixtureSince))))), mark: .running),
                fixtureItem(2, "Terminal", shellLifecycle()),
            ])),
            fixtureNode(3, "review", piLifecycle(session: panes.count > 1 ? "a long review of the release" : "review"), records: [.idle(.init(id: "", label: "12"))]),
        ])])
        snapshot.mapItems { if panes.contains($0.id.number) { $0.people = people } }
        return snapshot
    }

    func testSidebarPeople() throws {
        let previousNow = SidebarView.visualNow
        SidebarView.visualNow = 368_000_000_000
        defer { SidebarView.visualNow = previousNow }
        keepFolds()
        for dark in [false, true] {
            for state in ["one", "folded", "with-runtimes", "no-place", "four", "one-short-form", "label"] {
                let (_, list) = try sidebar(dark: dark)
                let people = state == "four" ? four : state == "one-short-form" ? clash : [ana]
                list.showFixture(tree(people, at: state == "four" ? [2, 3] : state == "label" ? [3] : [2]))
                list.peopleSection.collapsed = state == "folded"
                list.peopleSection.rows = people.enumerated().map { row($0.element, state == "no-place" ? "" : $0.offset == 0 ? state == "label" ? "2 @review" : "1 Terminal" : "website") }
                if state == "with-runtimes" || state == "folded" {
                    list.runtimeSection.collapsed = false
                    list.runtimeSection.rows = runtimes.map { .init(runtime: $0, panes: 1, stopping: false) }
                }
                list.layoutSubtreeIfNeeded()
                XCTAssertEqual(list.peopleSection.frame.maxY, list.runtimeSection.isHidden ? list.visualFilterControl.frame.minY : list.runtimeSection.frame.minY)
                sidebarSnapshot(list, "\(dark ? "dark" : "light")-\(state)", testName: "people")
            }
        }
    }

    func testRowWithARuntimeChildrenAndFourPeople() throws {
        keepFolds()
        let previousNow = SidebarView.visualNow
        SidebarView.visualNow = 368_000_000_000
        defer { SidebarView.visualNow = previousNow }
        let (_, list) = try sidebar(dark: false, width: 250)
        var snapshot = fixtureSnapshot(window: 1, pane: 1, [("main", [
            fixtureNode(1, "make verify", shellLifecycle()),
            fixtureNode(2, "web", piLifecycle(session: "web"), records: [.working(.init(id: "lint")), .idle(.init(id: "docs"))]),
        ])])
        snapshot.mapItems {
            guard $0.id.number == 2 else { return }
            $0.people = four
            $0.runtime = RuntimeMark.known(runtimes[0], routed: false)
        }
        list.showFixture(snapshot)
        list.layoutSubtreeIfNeeded()
        sidebarSnapshot(list, "light", testName: "people-full-row")
        let cells = (0..<list.visualTable.numberOfRows).compactMap { list.visualTable.view(atColumn: 0, row: $0, makeIfNecessary: true) as? SidebarCell }
        XCTAssertTrue(cells.contains { $0.visualTitle == "@web" }, "\(cells.map(\.visualTitle))")
    }

    func testAllSessionsSidebarPeople() throws {
        keepFolds()
        for dark in [false, true] {
            let (_, list) = try sidebar(dark: dark)
            let snapshot = tree([ana])
            let local = UUID(uuidString: "00000000-0000-0000-0000-000000000001")!
            let target = SessionMenuRow.Target(place: local, instance: snapshot.serverInstance, session: snapshot.client.session)
            let section = SessionSection(target: target, name: "main", place: .local, presence: .selected, snapshot: snapshot, scope: try XCTUnwrap(fixtureScope(snapshot)), projection: PaneProjection(snapshot))
            list.show(.sections([.local(local, .ready, [section])]))
            list.peopleSection.collapsed = false
            list.peopleSection.rows = [row(ana, "1 Terminal")]
            list.runtimeSection.rows = runtimes.map { .init(runtime: $0, panes: 1, stopping: false) }
            list.layoutSubtreeIfNeeded()
            XCTAssertTrue(list.runtimeSection.isHidden)
            XCTAssertFalse(list.peopleSection.isHidden)
            sidebarSnapshot(list, dark ? "dark" : "light", testName: "people-all-sessions")
        }
    }

    func testTabPeople() throws {
        let snapshot = tree([ana], at: [2, 3])
        XCTAssertEqual(SessionModel(fixture: snapshot).navigation(snapshot).tabs.map { $0.people.map(\.login) }, [["ana"], ["ana"]])
        var floating = tree([])
        guard case .open(let id, let name, let nodes, _) = floating.sessions[0], case .item(var float, _) = fixtureNode(9, "float", shellLifecycle()) else { return XCTFail("no session") }
        float.people = [ana]
        floating.sessions[0] = .open(id: id, name: name, nodes: nodes, floats: [float])
        XCTAssertEqual(SessionModel(fixture: floating).navigation(floating).tabs.flatMap(\.people), [])
        for dark in [false, true] {
            let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 600, height: 36), styleMask: [.titled, .fullSizeContentView], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.colorSpace = .displayP3
            window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
            defer { window.close() }
            let tabs = WindowTabs(frame: NSRect(x: 0, y: 0, width: 600, height: 36))
            tabs.theme = (theme(dark: dark), window.appearance)
            window.contentView?.wantsLayer = true
            window.contentView?.layer?.backgroundColor = theme(dark: dark).paper.cgColor
            window.contentView?.addSubview(tabs)
            func tab(_ number: UInt32, _ name: String, _ people: [PersonMark], unread: String? = nil) -> SessionModel.Tab {
                .init(id: WindowID(number: number), name: name, active: number == 0, status: .quiet, unread: unread, people: people)
            }
            tabs.entries = [tab(0, "zsh", [ana]), tab(1, "a long window title", four), tab(2, "review", [ana], unread: "12"), tab(3, "logs", clash)]
            tabs.layoutSubtreeIfNeeded()
            let content = try XCTUnwrap(window.contentView)
            checkSnapshot { verifySnapshot(of: content, as: .pixels, named: dark ? "dark" : "light", record: $0, testName: "people-tabs") }
        }
    }

    func testPaneCapsule() async throws { try await paneCapsule(dark: false) }
    func testDarkPaneCapsule() async throws { try await paneCapsule(dark: true) }
    func testNarrowPaneCapsule() async throws { try await narrowPaneCapsule(dark: false) }
    func testDarkNarrowPaneCapsule() async throws { try await narrowPaneCapsule(dark: true) }
    func testFloatCapsule() async throws { try await floatCapsule(dark: false) }
    func testDarkFloatCapsule() async throws { try await floatCapsule(dark: true) }

    // The server has no runtime: a model event would clear the mark, so the harness takes no more of them.
    private func showRuntime(in pane: PaneView) {
        let held = client
        client = nil
        addTeardownBlock { @MainActor in self.client = held }
        pane.runtimeMark = RuntimeMark.known(runtimes[0], routed: false)
        pane.layoutSubtreeIfNeeded()
    }

    private func paneCapsule(dark: Bool) async throws {
        let name = dark ? "dark" : "light"
        try await start(dark: dark)
        let pane = try XCTUnwrap(session.pane(PaneID(number: 1)))
        func show(_ people: [PersonMark]) async throws {
            pane.people = people
            try await settle()
            pane.layoutSubtreeIfNeeded()
        }
        try await show([ana])
        XCTAssertNil(pane.peopleCapsule.hitTest(NSPoint(x: pane.peopleCapsule.frame.midX, y: pane.peopleCapsule.frame.midY)))
        try await snapshot("\(name)-one", testName: "people-capsule")
        try await show(four)
        try await snapshot("\(name)-four", testName: "people-capsule")
        try await show([ana])
        try await hover(pane, true)
        try await snapshot("\(name)-toolbar", testName: "people-capsule")
        try await hover(pane, false)
        try await settle()
        showRuntime(in: pane)
        try await snapshot("\(name)-runtime", testName: "people-capsule")
        let pill = try XCTUnwrap(pane.peopleCapsule.superview?.subviews.first { $0 is RuntimePill })
        XCTAssertEqual(pane.peopleCapsule.frame.maxX, pill.frame.minX - 6)
        pane.runtimeMark = nil
        pane.showFind()
        try await settle()
        pane.layoutSubtreeIfNeeded()
        XCTAssertEqual(pane.peopleCapsule.frame.minY, 48)
        try await snapshot("\(name)-find", testName: "people-capsule")
    }

    private func narrowPaneCapsule(dark: Bool) async throws {
        try await start(width: 180, dark: dark)
        let pane = try XCTUnwrap(session.pane(PaneID(number: 1)))
        pane.people = four
        try await settle()
        showRuntime(in: pane)
        try await snapshot(dark ? "dark" : "light", testName: "people-capsule-narrow")
        XCTAssertFalse(try XCTUnwrap(pane.peopleCapsule.superview?.subviews.first { $0 is RuntimePill }).isHidden)
    }

    private func floatCapsule(dark: Bool) async throws {
        try await start(dark: dark, floats: #"[{"pane":\#(String(koPane(rawScript).dropFirst(8).dropLast())),"x":8,"y":4,"cols":40,"rows":10}]"#)
        let float = try XCTUnwrap(session.pane(PaneID(number: 2)))
        float.window?.appearance = window.appearance
        float.people = [ana]
        try await settle()
        showRuntime(in: float)
        let pill = try XCTUnwrap(float.peopleCapsule.superview?.subviews.first { $0 is RuntimePill })
        XCTAssertEqual(float.peopleCapsule.frame.minY, 8)
        XCTAssertEqual(float.peopleCapsule.frame.maxX, pill.frame.minX - 6)
        try await snapshot(dark ? "dark" : "light", testName: "people-capsule-float")
    }

    func testPaletteEntry() throws {
        for (theme, background, foreground) in [("light", "fff9ec", "424242"), ("dark", "171717", "c9c9c9")] {
            let config = directory.appendingPathComponent("\(theme).yaml")
            try configYAML(at: config, background: background, foreground: foreground).write(to: config, atomically: true, encoding: .utf8)
            let board = NSPasteboard(name: .init("people-palette-" + UUID().uuidString))
            defer { board.releaseGlobally() }
            let runtime = try XCTUnwrap(GhosttyRuntime(configFile: config.path, pasteboard: board))
            let entries = [
                PaletteEntry(id: .pane(.init(session: SessionID(number: 0), window: WindowID(number: 1), pane: PaneID(number: 2))), title: "Terminal", detail: "main", icon: .status(.running), operation: .run {}),
                PaletteEntry(id: .person("ana"), title: "Go to Ana Lind", detail: "1 Terminal", operation: .run {}),
            ]
            let palette = PaletteView(runtime: runtime, entries: entries)
            palette.rootEntries = { entries }
            let panel = PalettePanel(palette: palette, closed: {})
            defer { panel.close() }
            palette.layoutSubtreeIfNeeded()
            checkSnapshot { verifySnapshot(of: palette as NSView, as: .pixels, named: theme, record: $0, testName: "people-palette") }
        }
    }

    func testArrowsReturnAndAClickInTheFooter() throws {
        keepFolds()
        let (window, list) = try sidebar(dark: false)
        list.showFixture(tree([ana]))
        list.peopleSection.collapsed = false
        list.peopleSection.rows = [row(ana, "1 make verify"), row(four[1], "")]
        list.runtimeSection.collapsed = false
        list.runtimeSection.rows = runtimes.map { .init(runtime: $0, panes: 1, stopping: false) }
        list.layoutSubtreeIfNeeded()
        var opened: [String] = []
        list.peopleSection.open = { opened.append($0) }
        func key(_ code: UInt16) throws {
            let event = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil, characters: "", charactersIgnoringModifiers: "", isARepeat: false, keyCode: code))
            window.firstResponder?.keyDown(with: event)
        }
        let people = list.peopleSection, runtime = list.runtimeSection
        Sidebar.grantFocus(in: window) { list.focus() }
        list.table.selectRowIndexes([list.table.numberOfRows - 1], byExtendingSelection: false)
        try key(125)
        XCTAssertEqual(people.selection, .header)
        XCTAssertTrue(window.firstResponder === people)
        try key(125)
        XCTAssertEqual(people.selection, .row("ana"))
        try key(36)
        try key(125)
        XCTAssertEqual(people.selection, .row("bo"))
        try key(36)
        try key(49)
        XCTAssertEqual(opened, ["ana"])
        try key(125)
        XCTAssertTrue(window.firstResponder === runtime)
        XCTAssertEqual(runtime.selection, .header)
        try key(125)
        try key(125)
        XCTAssertTrue(window.firstResponder === list.visualFilterControl)
        try key(126)
        try key(126)
        XCTAssertEqual(runtime.selection, .header)
        try key(126)
        XCTAssertEqual(people.selection, .row("bo"))
        try key(126)
        try key(126)
        try key(126)
        XCTAssertTrue(window.firstResponder === list.table)
        for index in 0..<2 {
            let point = people.convert(NSPoint(x: 60, y: people.rowRect(index).midY), to: nil)
            people.mouseDown(with: try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDown, location: point, modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 0)))
        }
        XCTAssertEqual(opened, ["ana", "ana"])
    }
}
