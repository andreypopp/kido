import Foundation
import Testing
import KoModel
@testable import SidebarFeed

@Test func onlyTheClientsShownRecordIsMarked() {
    let snapshot = makeSnapshot([pane(0, lifecycle: koaAgent(), records: [
        .idle(.init(id: "a", selectable: true)),
        .idle(.init(id: "b", selectable: true))
    ])])
    let id = SidebarRow.ID.pane(snapshot.client.session, snapshot.client.pane)
    let rows = sidebarRows(snapshot, expanded: [id])
    #expect(rows.filter(\.focused).map(\.id) == [id])
    let marked = sidebarRows(snapshot, shown: [snapshot.client.pane: .record("b")])
    #expect(marked.filter(\.focused).map(\.title) == ["b"])
    // A cold page has no shown record: the pane row still picks the Inbox, else the load restores the saved topic.
    #expect(rows.first?.recordActivation == .root)

    let removed = makeSnapshot([pane(0, lifecycle: koaAgent(), records: [.idle(.init(id: "a", selectable: true))])])
    let stale = sidebarRows(removed, expanded: [id], shown: [snapshot.client.pane: .record("b")])
    #expect(stale.filter(\.focused).map(\.id) == [id])
}

private let root = KoSchema.ProgramRecord.idle(.init(id: ""))

private func snapshot(_ records: [KoSchema.ProgramRecord], recordsSeen: Bool = false) -> Snapshot {
    makeSnapshot([pane(0, lifecycle: koaAgent(), records: records, recordsSeen: recordsSeen)])
}

private func programs(_ snapshot: Snapshot, _ json: String?) throws -> [SidebarRow] {
    let id = SidebarRow.ID.pane(snapshot.client.session, snapshot.client.pane)
    let shown: [PaneID: ShownRecord] = try json.map { [snapshot.client.pane: try #require(ShownRecord(json: $0))] } ?? [:]
    return sidebarRows(snapshot, expanded: [id], shown: shown).filter { if case .program = $0.id { true } else { false } }
}

@Test func aSuppliedRecordIsARowWhileNoServerRecordHasItsID() throws {
    let records: [KoSchema.ProgramRecord] = [root, .idle(.init(id: "topic/a", selectable: true, title: "A"))]
    let rows = try programs(snapshot(records), #"{"id":"topic/old","title":"Old","colour":2,"label":"3"}"#)
    #expect(rows.map(\.title) == ["A", "Old"])
    #expect(rows.map(\.focused) == [false, true])
    #expect(rows[1].pick?.actions == .select && rows[1].closing == nil)
    #expect(rows[1].label == "3" && rows[1].colour == 2)

    let server = try programs(snapshot(records), #"{"id":"topic/a","title":"Mine"}"#)
    #expect(server.map(\.title) == ["A"])
    #expect(server.map(\.focused) == [true])
}

@Test func aSuppliedRecordIsTheLastSiblingAndALeaf() throws {
    let records: [KoSchema.ProgramRecord] = [root, .idle(.init(id: "topic/a", selectable: true)), .idle(.init(id: "z"))]
    let rows = try programs(snapshot(records), #"{"id":"topic","title":"T"}"#)
    #expect(rows.map(\.title) == ["topic/a", "z", "T"])
    #expect(rows.map(\.indent) == [1, 1, 1])
    #expect(rows[2].disclosure == .none)
}

@Test func aSuppliedRecordNeedsARootRecord() throws {
    #expect(try programs(snapshot([.idle(.init(id: "a"))]), #"{"id":"old","title":"Old"}"#).map(\.title) == ["a"])
}

@Test func aSuppliedRecordDrawsAsAnEqualServerRecord() throws {
    let server = snapshot([root, .blocked(.init(colour: 1, id: "b", label: "l", msg: "allow?", selectable: true, title: "T"))])
    let supplied = try programs(snapshot([root]), #"{"id":"b","state":"blocked","colour":1,"label":"l","msg":"allow?","title":"T"}"#)
    let id = SidebarRow.ID.program(server.client.session, server.client.pane, Data("b".utf8))
    let drawn = sidebarRows(server, expanded: [.pane(server.client.session, server.client.pane)], shown: [server.client.pane: .record("b")]).filter { $0.id == id }
    #expect(supplied == drawn)
}

@Test func aSuppliedDoneIsQuietWhenThePaneIsSeen() throws {
    let json = #"{"id":"d","state":"done","title":"D"}"#
    #expect(try programs(snapshot([root]), json).map(\.status) == [.done])
    #expect(try programs(snapshot([root], recordsSeen: true), json).map(\.status) == [.quiet])
}

@Test func aRecordWithOnlyAnIDNamesAServerRecord() {
    #expect(ShownRecord(json: #"{"id":""}"#) == .root)
    #expect(ShownRecord(json: #"{"id":"a/b"}"#) == .record("a/b"))
    #expect(ShownRecord(json: #"{"id":"a/b","state":"idle"}"#) == .record("a/b"))
    #expect(ShownRecord(json: #"{"id":"","title":"x"}"#) == .root)
}

@Test func theRecordParserRefusesEachFieldAndLimit() {
    func text(_ count: Int) -> String { String(repeating: "a", count: count) }
    let segment = text(32), id = Array(repeating: segment, count: 3).joined(separator: "/") + "/" + text(29)
    #expect(id.utf8.count == 128)
    #expect(ShownRecord(json: #"{"id":"\#(id)","title":"\#(text(192))","msg":"\#(text(2048))","label":"\#(text(16))","colour":5,"state":"working","progress":100}"#) != nil)
    let refused = [
        #"{}"#, #"[]"#, "x", #"{"id":1}"#,
        #"{"id":"\#(id)a"}"#, #"{"id":"\#(text(33))"}"#, #"{"id":"a//b"}"#, #"{"id":"a b"}"#, #"{"id":"a/"}"#, #"{"id":"a/a/a/a/a/a/a/a/a"}"#, #"{"id":"é"}"#,
        #"{"id":"a","title":""}"#, #"{"id":"a","title":"\#(text(193))"}"#, #"{"id":"a","title":"a\nb"}"#, #"{"id":"a","title":1}"#,
        #"{"id":"a","msg":""}"#, #"{"id":"a","msg":"\#(text(2049))"}"#, #"{"id":"a","msg":"a\u0085b"}"#,
        #"{"id":"a","label":""}"#, #"{"id":"a","label":"ééééééééé"}"#,
        #"{"id":"a","colour":6}"#, #"{"id":"a","colour":-1}"#, #"{"id":"a","colour":1.5}"#,
        #"{"id":"a","progress":101}"#, #"{"id":"a","progress":-1}"#, #"{"id":"a","state":"working","progress":true}"#,
        #"{"id":"a","state":"x"}"#, #"{"id":"a","kind":"x"}"#,
        #"{"id":"a","app":"koa"}"#, #"{"id":"a","started":1}"#, #"{"id":"a","selectable":true}"#, #"{"id":"a","closeable":false}"#, #"{"id":"a","promptable":null}"#,
    ]
    for json in refused { #expect(ShownRecord(json: json) == nil, "\(json.prefix(80))") }
}
