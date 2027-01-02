import AppKit
import KoClientKit
import KoModel
import SidebarFeed
import XCTest
@testable import Kido

@MainActor final class PeopleTests: KoTestCase {
    func testGoingToAPersonJumpsToTheirPaneWhereverItIs() throws {
        let dir = try server()
        let program = #"{"command":{"type":"argv","argv":["/bin/cat"]}}"#
        let tiled = #"{"pane":{"new":\#(program)}}"#
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"near","windows":[{"name":"w","tree":{"split":"h","children":[\#(tiled),\#(tiled)]}}],"floats":[{"pane":{"new":\#(program)},"x":2,"y":2,"cols":20,"rows":6}]},{"name":"far","windows":[{"name":"f","tree":\#(tiled)}]}]}}"#, dir: dir)
        let board = NSPasteboard(name: .init("people-" + UUID().uuidString))
        let owner = privateOwner(host: .local, runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)), start: false)
        owner.connection.testServerDir = dir
        addTeardownBlock { @MainActor in
            owner.close()
            board.releaseGlobally()
        }
        owner.start()
        wait("the owner shows the first session") { owner.testBanner.isHidden && owner.testSession?.activePane != nil }
        let layout = try XCTUnwrap(owner.testModel?.layout.layout)
        let near = try XCTUnwrap(layout.openSessions.first)
        let panes = try XCTUnwrap(near.windows.first).panes
        let float = try XCTUnwrap(near.floats.first?.pane)
        let far = try XCTUnwrap(layout.openSessions.last?.windows.first?.panes.first)
        func arrive(_ devices: [PaneID?]) throws {
            var model = try XCTUnwrap(owner.testModel)
            model.people = [.init(devices: devices.map { .init(device: "mac", pane: $0) }, person: .init(login: "ana", owner: false))]
            owner.testModel = model
        }
        func place() throws -> String {
            owner.personPlace(try XCTUnwrap(owner.testModel?.peopleSorted.first).present).text
        }
        func title(_ pane: PaneID) throws -> String { try XCTUnwrap(owner.projection.items[pane]).item.rowTitle }
        for (devices, expected) in [([nil, panes[1]], panes[1]), ([float], float), ([far], far)] {
            try arrive(devices)
            XCTAssertEqual(try place(), expected == far ? "far" : expected == float ? try title(float) : "1 " + (try title(expected)))
            owner.goToPerson("ana")
            wait("the selection is at \(expected)") { owner.testModel?.selection.pane == expected }
            wait("the window shows it") { owner.projection.placements[expected]?.session == owner.navigation.session }
        }
        var model = try XCTUnwrap(owner.testModel)
        model.people = []
        owner.testModel = model
        owner.goToPerson("ana")
        XCTAssertEqual(owner.testModel?.selection.pane, far)
        try arrive([nil])
        XCTAssertEqual(try place(), "")
        XCTAssertNil(owner.personPlace(try XCTUnwrap(owner.testModel?.peopleSorted.first).present).target)
    }

    func testAPaneMadeLaterHasItsNamesAndANewServerHasNone() throws {
        let dir = try server()
        let pane = #"{"pane":{"new":{"command":{"type":"argv","argv":["/bin/cat"]}}}}"#
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"s","windows":[{"name":"a","tree":\#(pane)},{"name":"b","tree":\#(pane)}]}]}}"#, dir: dir)
        let board = NSPasteboard(name: .init("people-" + UUID().uuidString))
        let owner = privateOwner(host: .local, runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)), start: false)
        owner.connection.testServerDir = dir
        addTeardownBlock { @MainActor in
            owner.close()
            board.releaseGlobally()
        }
        owner.start()
        wait("the owner shows the session") { owner.testBanner.isHidden && owner.testSession?.activePane != nil }
        var model = try XCTUnwrap(owner.testModel)
        let other = try XCTUnwrap(model.layout.layout.openSessions.first?.windows.last)
        let there = try XCTUnwrap(other.panes.first)
        XCTAssertNil(owner.testSession?.pane(there))
        model.people = [.init(devices: [.init(device: "mac", pane: there)], person: .init(login: "ana", owner: false))]
        owner.testModel = model
        owner.testReceive(try XCTUnwrap(Snapshot(model: model, marks: [:])))
        owner.showWindow(other.id)
        XCTAssertEqual(owner.testSession?.pane(there)?.peopleCapsule.people.map(\.login), ["ana"])
        XCTAssertEqual(owner.sidebar.list.peopleSection.rows.map(\.login), ["ana"])

        owner.testReceive(.welcome(client: try XCTUnwrap(owner.testClientID), fresh: true))
        XCTAssertEqual(owner.sidebar.list.peopleSection.rows.map(\.login), [])
        XCTAssertEqual((owner.testSession?.retainedPanes ?? []).flatMap(\.peopleCapsule.people), [])
    }
}
