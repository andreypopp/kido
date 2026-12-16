import Testing
import KoModel
@testable import SidebarFeed

@Test func serverSelectionDoesNotMarkRecord() {
    let snapshot = makeSnapshot([pane(0, lifecycle: koaAgent(), records: [
        .idle(.init(id: "a", selection: .selected)),
        .idle(.init(id: "b", selection: .offered))
    ])])
    let id = SidebarRow.ID.pane(snapshot.client.session, snapshot.client.pane)
    let rows = sidebarRows(snapshot, expanded: [id])
    #expect(rows.filter(\.focused).map(\.id) == [id])
    let marked = sidebarRows(snapshot, shown: [snapshot.client.pane: .record("b")])
    #expect(marked.filter(\.focused).map(\.title) == ["b"])
    let unnamed = sidebarRows(snapshot, expanded: [id], shown: [snapshot.client.pane: .unnamed])
    #expect(unnamed.filter(\.focused).map(\.id) == [id])
    #expect(unnamed.first?.recordActivation == .root)

    let removed = makeSnapshot([pane(0, lifecycle: koaAgent(), records: [.idle(.init(id: "a", selection: .selected))])])
    let stale = sidebarRows(removed, expanded: [id], shown: [snapshot.client.pane: .record("b")])
    #expect(stale.filter(\.focused).map(\.id) == [id])
}
