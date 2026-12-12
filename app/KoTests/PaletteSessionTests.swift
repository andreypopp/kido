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
        XCTAssertEqual(row.symbol, "rectangle.stack")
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
