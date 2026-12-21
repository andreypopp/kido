import AppKit
import KoModel
import KoClientKit
import SidebarFeed
import XCTest
@testable import Kido

@MainActor final class StoppedSessionTests: KoTestCase {
    func testStoppedHeadsKeepOrderAndHaveNoRowsOrControls() throws {
        let metrics = SidebarMetrics(try AppConfig.defaults().config.app.sidebar)
        let place = UUID(), instance = ServerInstance("fixture")
        let first = SessionMenuRow.Target(place: place, instance: instance, session: .init(number: 7))
        let second = SessionMenuRow.Target(place: place, instance: instance, session: .init(number: 2))
        let content = SidebarContent.sections([.local(place, .ready, [
            .init(target: first, name: "notes", place: .local, content: .closed),
            .init(target: second, name: "release", place: .local, content: .opening),
        ])])
        let entries = content.entries(folded: [first, second])
        XCTAssertEqual(entries.map(\.id), [.session(first), .session(second), .newSession])
        for (index, word) in [(0, "stopped"), (1, "starting")] {
            guard case .session(let header) = entries[index] else { return XCTFail("Expected a session head") }
            XCTAssertEqual(metrics.sessionHeight(header), 34)
            let cell = SessionHeaderCell(metrics)
            cell.frame = NSRect(x: 0, y: 0, width: 280, height: 34)
            cell.configure(header)
            cell.layoutSubtreeIfNeeded()
            XCTAssertEqual(cell.accessibilityLabel(), header.name + ", " + word)
            let labels = cell.subviews.compactMap { $0 as? NSTextField }
            let name = try XCTUnwrap(labels.first { $0.stringValue == header.name })
            let status = try XCTUnwrap(labels.first { $0.stringValue == word })
            XCTAssertEqual(name.font, metrics.stoppedNameFont)
            XCTAssertEqual(name.textColor, Chrome.defaultTheme.secondary)
            XCTAssertEqual(status.font?.pointSize, metrics.detail)
            XCTAssertEqual(status.textColor, Chrome.defaultTheme.faint)
            XCTAssertEqual(name.frame.minY + name.firstBaselineOffsetFromTop, status.frame.minY + status.firstBaselineOffsetFromTop, accuracy: 0.01)
            XCTAssertTrue(cell.subviews.compactMap { $0 as? ActionButton }.filter { $0.accessibilityLabel() == "New Window" }.allSatisfy(\.isHidden))
            let dots = try XCTUnwrap(cell.subviews.first { $0 is WorkingDots })
            XCTAssertEqual(dots.isHidden, index == 0)
        }
    }

    func testClickAndReturnStartButArrowsAndStartingClicksDoNothing() throws {
        let metrics = SidebarMetrics(try AppConfig.defaults().config.app.sidebar)
        let place = UUID(), target = SessionMenuRow.Target(place: place, instance: ServerInstance("fixture"), session: .init(number: 7))
        let list = SidebarView(metrics: metrics)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 280, height: 160), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = list
        defer { window.close() }
        var starts = 0
        list.sessionAction = { destination, action in
            XCTAssertEqual(destination, target)
            if case .open = action { starts += 1 } else { XCTFail("Expected start") }
        }
        for starting in [false, true] {
            list.show(.sections([.local(place, .ready, [.init(target: target, name: "notes", place: .local, content: starting ? .opening : .closed)])]))
            list.layoutSubtreeIfNeeded()
            let cell = try XCTUnwrap(list.table.view(atColumn: 0, row: 0, makeIfNecessary: true) as? SessionHeaderCell)
            let click = try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
            cell.mouseDown(with: click)
            list.table.selectRowIndexes([0], byExtendingSelection: false)
            for key in [UInt16(123), 124, 36] {
                let event = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil, characters: "", charactersIgnoringModifiers: "", isARepeat: false, keyCode: key))
                list.table.keyDown(with: event)
            }
            XCTAssertEqual(starts, 2)
            XCTAssertEqual(list.visualEntries.count, 2)
        }
    }

    func testStartingTitleUsesTheWorkingMark() throws {
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        defer { owner.close() }
        owner.sidebar.updateSessionTitle("notes", hostLabel: nil, starting: true)
        let title = owner.sidebar.sessionTitle
        XCTAssertEqual(title.title, "notes")
        XCTAssertEqual(title.accessibilityLabel(), "notes, starting")
        XCTAssertTrue(title.starting)
        XCTAssertFalse(try XCTUnwrap(title.subviews.first { $0 is WorkingDots }).isHidden)
        owner.sidebar.updateSessionTitle("main", hostLabel: nil)
        XCTAssertFalse(title.starting)
        XCTAssertTrue(try XCTUnwrap(title.subviews.first { $0 is WorkingDots }).isHidden)
    }

    func testStoppedPanelItemSupportsClickAndOptionClick() throws {
        let place = UUID(), instance = ServerInstance("fixture")
        let target = SessionMenuRow.Target(place: place, instance: instance, session: .init(number: 7))
        let panel = SessionMenuPanel()
        defer { panel.close() }
        panel.update(sessionMenuRows(groups: [.init(id: place, place: .local, directory: .init(instance: instance, sessions: [.closed(id: target.session, name: "notes")]))], selected: nil, elsewhere: []))
        XCTAssertTrue(panel.visualRows.contains(.session(target, "notes", presence: .closed)))
        var choices: [Bool] = []
        panel.activate = { action in
            guard case .session(let selected, let newWindow) = action else { return XCTFail("Expected a session") }
            XCTAssertEqual(selected, target)
            choices.append(newWindow)
        }
        panel.visualClickSession(target, modifiers: [])
        panel.visualClickSession(target, modifiers: .option)
        XCTAssertEqual(choices, [false, true])
    }

    func testPaletteReturnStartsTheSessionAndClosesThePalette() throws {
        let dir = try serverWithWindows([1])
        let seed = try connect(dir) { _ in }
        _ = try seed.edit(try seed.model().newSession("notes"))
        wait("both session files saved") { FileManager.default.fileExists(atPath: dir + "/sessions/session_1/layout.json") && FileManager.default.fileExists(atPath: dir + "/sessions/session_2/layout.json") }
        seed.close()
        try offMain("stop before starting the palette") { try KoClient.stopServer(dir: dir) }
        wait("server stopped") { !serverHasListener(dir) }
        _ = try server(at: dir)
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(dir + "/socket"); $0.testServerDir = dir }
        let owner = try XCTUnwrap(app.open(.local))
        defer { app.closePalette(); app.owners.forEach { $0.close() }; app.connections.forEach { $0.close() } }
        wait("the saved session is stopped") { owner.testBanner.isHidden && owner.testModel?.layout.layout.closedSessions.contains(.init(number: 2)) == true }
        app.togglePalette()
        let palette = try XCTUnwrap(app.palettePanel).palette
        palette.enter(.sessions)
        palette.field.stringValue = "notes"
        palette.reloadMode()
        XCTAssertEqual(palette.selectedEntry?.title, "Session · Local › notes")
        if case .symbol(let name) = palette.selectedEntry?.icon { XCTAssertEqual(name, "rectangle.stack") }
        else { XCTFail("the stopped session row has its stack icon") }
        XCTAssertEqual(palette.selectedEntry?.detail, "stopped")
        XCTAssertTrue(palette.control(palette.field, textView: NSTextView(), doCommandBy: #selector(NSResponder.insertNewline(_:))))
        XCTAssertNil(app.palettePanel)
        wait("Return started the saved session") { owner.testModel?.selection.session == SessionID(number: 2) }
        XCTAssertEqual(owner.sidebar.sessionTitle.title, "notes")
    }

    func testPaletteDoesNotSearchTheStoppedDetail() {
        let target = SessionMenuRow.Target(place: UUID(), instance: ServerInstance("fixture"), session: .init(number: 7))
        let entry = PaletteEntry(id: .session(target), title: "Session · Local › notes", detail: "stopped", icon: .symbol("rectangle.stack"), operation: .session(target, state: .closed))
        XCTAssertTrue(entry.isClosedSession)
        if case .symbol(let name) = entry.icon { XCTAssertEqual(name, "rectangle.stack") }
        else { XCTFail("the stopped session row has its stack icon") }
        XCTAssertTrue(entry.detailAtRight)
        XCTAssertTrue(PaletteEntry.ranked([entry], query: "stopped").isEmpty)
        XCTAssertEqual(PaletteEntry.ranked([entry], query: "notes").map(\.entry.id), [entry.id])
    }
}
