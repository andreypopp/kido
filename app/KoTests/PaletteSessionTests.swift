import AppKit
import KoClientKit
import KoModel
import KidoPairing
import SidebarFeed
import XCTest
@testable import Kido

@MainActor final class PaletteSessionTests: KoTestCase {
    func testSessionRowsAndRouting() throws {
        let dir = try serverWithWindows([1])
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(dir + "/socket"); $0.testServerDir = dir }
        let owner = try XCTUnwrap(app.open(.local))
        defer { app.closePalette(); app.owners.forEach { $0.close() }; app.connections.forEach { $0.close() } }
        wait("session directory") { owner.connection.model != nil && owner.testBanner.isHidden }
        let rows = app.sessionEntries(owner: owner)
        let row = try XCTUnwrap(rows.first)
        if case .symbol(let name) = row.icon { XCTAssertEqual(name, "rectangle.stack") }
        else { XCTFail("the session row has its stack icon") }
        XCTAssertEqual(row.detail, "Session · Local · this window")
        XCTAssertEqual(app.paletteEntries(owner: owner, responder: nil).first?.id, row.id)
        XCTAssertEqual(PaletteEntry.ranked(rows, query: "session local").count, 1)
        app.togglePalette()
        let palette = try XCTUnwrap(app.palettePanel).palette
        palette.enter(.sessions)
        XCTAssertEqual(palette.field.placeholderString, "Session name")
        palette.chooseEntry(row, false)
        XCTAssertNil(app.palettePanel)
        XCTAssertEqual(app.owners.count, 1)
        app.togglePalette()
        try XCTUnwrap(app.palettePanel).palette.chooseEntry(row, true)
        XCTAssertEqual(app.owners.count, 1)
        XCTAssertTrue(app.applicationDockMenu(NSApp)?.items.contains { $0.title == "Stop Local Server" } == true)
        XCTAssertTrue(app.paletteEntries(owner: owner, responder: nil).contains { $0.id == .stopServer })
        let client = try XCTUnwrap(owner.testClient)
        _ = try client.edit(try client.model().newSession("other"))
        wait("other session") { app.sessionEntries(owner: owner).count == 2 }
        let otherRow = try XCTUnwrap(app.sessionEntries(owner: owner).first { $0.title == "other" })
        XCTAssertEqual(otherRow.detail, "Session · Local")
        app.togglePalette()
        try XCTUnwrap(app.palettePanel).palette.chooseEntry(otherRow, true)
        XCTAssertEqual(app.owners.count, 2)
        wait("other session window") { app.owners[1].testBanner.isHidden }
        XCTAssertEqual(app.sessionEntries(owner: owner).first { $0.title == "other" }?.detail, "Session · Local · in another window")
        app.togglePalette()
        try XCTUnwrap(app.palettePanel).palette.chooseEntry(otherRow, false)
        XCTAssertEqual(app.owners.count, 2)
        owner.connection.close()
        XCTAssertNotNil(row.check())
    }

    func testPaletteCloseFocusesThePaneSelectedWhileItWasOpen() throws {
        let dir = try serverWithWindows([2])
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        let owner = try XCTUnwrap(app.open(.local, start: false))
        defer { app.closePalette(); app.owners.forEach { $0.close() }; app.connections.forEach { $0.close() } }
        owner.connection.testServerDir = dir
        owner.start()
        wait("the first pane has the focus") { PaneView.owner(owner.window.firstResponder)?.pane == PaneID(number: 1) }
        app.togglePalette()
        try XCTUnwrap(owner.testClient).select(KO_SELECT_PANE, PaneID(number: 2))
        wait("the second pane is selected") { owner.testModel?.selection.pane == PaneID(number: 2) }
        app.closePalette()
        XCTAssertEqual(PaneView.owner(owner.window.firstResponder)?.pane, PaneID(number: 2))
    }

    func testMovePaneWindowAndPlaceSteps() throws {
        let dir = try serverWithWindows([2, 1, 2])
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(dir + "/socket"); $0.testServerDir = dir }
        let owner = try XCTUnwrap(app.open(.local))
        defer { app.closePalette(); app.owners.forEach { $0.close() }; app.connections.forEach { $0.close() } }
        wait("the layout is ready") { owner.connection.model != nil && owner.testBanner.isHidden && owner.testSession?.pane(PaneID(number: 1)) != nil }
        let pane = PaneID(number: 1), window = WindowID(number: 2)
        let responder = try XCTUnwrap(owner.testSession?.pane(pane))
        let root = try XCTUnwrap(app.paletteEntries(owner: owner, responder: responder).first { $0.title == "Move Pane to Window…" })
        guard case .enter(.move(.window(let source))) = root.operation else { return XCTFail("the root row opens the window step") }
        XCTAssertEqual(source, pane)
        XCTAssertEqual(root.detail, "")
        let rows = PaletteEntry.moveStep(.window(pane: pane), owner: owner)
        XCTAssertEqual(rows.map(\.id), [.moveWindow(window), .moveWindow(WindowID(number: 3)), .moveNewWindow])
        XCTAssertEqual(rows.compactMap { if case .number(let number) = $0.icon { number } else { nil } }, [2, 3])
        XCTAssertEqual(rows.last?.detail, "the pane alone")
        XCTAssertEqual(PaletteEntry.moveStep(.window(pane: PaneID(number: 3)), owner: owner).map(\.id), [.moveWindow(WindowID(number: 1)), .moveWindow(WindowID(number: 3))])
        let client = try XCTUnwrap(owner.testClient)
        _ = try client.edit(.toggleZoom(.init(pane: PaneID(number: 4))))
        ownerCaughtUp(owner, client)
        let zoomed = try XCTUnwrap(PaletteEntry.moveStep(.window(pane: pane), owner: owner).first { $0.id == .moveWindow(WindowID(number: 3)) })
        XCTAssertTrue(zoomed.inert)
        XCTAssertEqual(zoomed.detail, "zoomed")
        let places = PaletteEntry.moveStep(.place(pane: pane, window: window), owner: owner)
        XCTAssertEqual(places.map(\.id), (0..<6).map(PaletteEntry.ID.movePlace))
        XCTAssertTrue(places[0].title.hasPrefix("Right of "))
        XCTAssertEqual(places[4].title, "Right edge of the window")
        XCTAssertEqual(places[5].title, "Bottom edge of the window")
        let palette = PaletteView(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)), entries: [])
        palette.moveEntries = { PaletteEntry.moveStep($0, owner: owner) }
        palette.enter(.move(.window(pane: pane)))
        XCTAssertEqual(palette.field.placeholderString, "Window")
        var choices = 0
        palette.chooseEntry = { _, _ in choices += 1 }
        palette.choose(1)
        XCTAssertEqual(choices, 0)
        XCTAssertNil(palette.error)
        palette.enter(.move(.place(pane: pane, window: window)))
        XCTAssertEqual(palette.field.placeholderString, "Place")
        XCTAssertTrue(palette.control(palette.field, textView: NSTextView(), doCommandBy: #selector(NSResponder.cancelOperation(_:))))
        XCTAssertEqual(palette.mode, .move(.window(pane: pane)))
        XCTAssertTrue(palette.control(palette.field, textView: NSTextView(), doCommandBy: #selector(NSResponder.cancelOperation(_:))))
        XCTAssertEqual(palette.mode, .root)
        palette.chooseEntry = { entry, _ in
            switch entry.operation {
            case .enter(let mode): palette.enter(mode)
            case .run(let action): action()
            default: XCTFail("a move row enters a step or runs a move")
            }
        }
        palette.enter(.move(.window(pane: pane)))
        for _ in 0..<2 {
            XCTAssertTrue(palette.control(palette.field, textView: NSTextView(), doCommandBy: #selector(NSResponder.insertNewline(_:))))
        }
        wait("the move arrives selected") { owner.shownWindow == window && owner.testModel?.selection.pane == pane && !owner.testEditing && owner.testNavigationIdle }
        XCTAssertEqual(owner.testHistory.target(.back), .init(session: SessionID(number: 1), window: WindowID(number: 1), pane: PaneID(number: 2)))
        owner.navigateHistoryBack(nil)
        wait("Back selects the source window's repaired focus") { owner.shownWindow == WindowID(number: 1) && owner.testModel?.selection.pane == PaneID(number: 2) && owner.testNavigationIdle }
        XCTAssertEqual(owner.testHistory.target(.forward), .init(session: SessionID(number: 1), window: window, pane: pane))
        owner.navigateHistoryForward(nil)
        wait("Forward selects the moved pane") { owner.shownWindow == window && owner.testModel?.selection.pane == pane && owner.testNavigationIdle }
        let sourceView = try XCTUnwrap(owner.testSession?.pane(pane))
        owner.testSession?.paneCommand(.zoom, pane)
        wait("the moved pane is zoomed") { owner.testModel?.layout.layout.window(window)?.effectiveZoom == pane }
        XCTAssertFalse(app.paletteEntries(owner: owner, responder: sourceView).contains { $0.title == "Move Pane to Window…" })
        owner.testSession?.paneCommand(.zoom, pane)
        wait("the zoom ends") { owner.testModel?.layout.layout.window(window)?.effectiveZoom == nil }
        owner.testSession?.paneCommand(.float, pane)
        wait("the pane floats") { owner.testModel?.layout.layout.openSessions.first?.floats.contains { $0.pane == pane } == true }
        XCTAssertFalse(app.paletteEntries(owner: owner, responder: sourceView).contains { $0.title == "Move Pane to Window…" })
    }

    func testMovePaneWindowEdgeAndNewWindowArrivals() throws {
        let dir = try serverWithWindows([2, 1])
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(dir + "/socket"); $0.testServerDir = dir }
        let owner = try XCTUnwrap(app.open(.local))
        defer { app.owners.forEach { $0.close() }; app.connections.forEach { $0.close() } }
        let pane = PaneID(number: 1), destination = WindowID(number: 2)
        wait("the layout is ready") { owner.testSession?.pane(pane) != nil && owner.testModel?.layout.layout.windows.count == 2 }
        let edge = try XCTUnwrap(PaletteEntry.moveStep(.place(pane: pane, window: destination), owner: owner).first { $0.id == .movePlace(4) })
        guard case .run(let moveEdge) = edge.operation else { return XCTFail("the edge row runs its move") }
        moveEdge()
        wait("the edge move arrives") { owner.shownWindow == destination && owner.testModel?.selection.pane == pane && !owner.testEditing && owner.testNavigationIdle }
        XCTAssertEqual(owner.testModel?.layout.layout.window(destination)?.panes, [PaneID(number: 3), pane])
        let new = try XCTUnwrap(PaletteEntry.moveStep(.window(pane: pane), owner: owner).last)
        XCTAssertEqual(new.id, .moveNewWindow)
        guard case .run(let moveNew) = new.operation else { return XCTFail("New Window runs its move") }
        moveNew()
        wait("the new window arrives selected") {
            owner.testModel?.layout.layout.windows.count == 3 && owner.shownWindow != destination && owner.testModel?.selection.pane == pane && !owner.testEditing && owner.testNavigationIdle
        }
        let created = try XCTUnwrap(owner.shownWindow)
        XCTAssertEqual(owner.testModel?.layout.layout.window(created)?.panes, [pane])
        XCTAssertEqual(owner.testHistory.target(.back), .init(session: SessionID(number: 1), window: destination, pane: PaneID(number: 3)))
    }

    func testCommandReturnOnlyChoosesSessions() throws {
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let target = SessionMenuRow.Target(place: UUID(), instance: ServerInstance("test"), session: SessionID(number: 1))
        let session = PaletteEntry(id: .session(target), title: "Session", detail: "", operation: .session(target, state: .open))
        let command = PaletteEntry(id: .stopServer, title: "Stop Local Server", detail: "", operation: .run { XCTFail("Command-Return must not run a command") })
        let palette = PaletteView(runtime: runtime, entries: [session])
        let panel = PalettePanel(palette: palette, closed: {})
        defer { panel.close() }
        let event = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .command,
            timestamp: 0, windowNumber: panel.windowNumber, context: nil, characters: "\r",
            charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36))
        var choices: [(PaletteEntry.ID, Bool)] = []
        palette.chooseEntry = { choices.append(($0.id, $1)) }
        XCTAssertTrue(panel.performKeyEquivalent(with: event))
        XCTAssertEqual(choices.count, 1)
        XCTAssertEqual(choices.first?.0, session.id)
        XCTAssertEqual(choices.first?.1, true)
        palette.refresh([command])
        XCTAssertTrue(panel.performKeyEquivalent(with: event))
        XCTAssertEqual(choices.count, 1)
    }

    func testHostsWithoutStopTransportCannotStop() throws {
        let dir = try serverWithWindows([1])
        let local = Connection(host: .local)
        local.testServerDir = dir
        local.testEndpoint = .unix(dir + "/socket")
        defer { local.close() }
        local.start()
        wait("directory model") { local.model != nil }
        let model = try XCTUnwrap(local.model)
        for host in [Host.tls(try ServerName("example.com")), .remote("example")] {
            let connection = Connection(host: host)
            connection.testReadyDirectory(model)
            XCTAssertEqual(connection.sessionPresentation, .ready)
            XCTAssertFalse(connection.canStop)
            connection.close()
        }
    }
}
