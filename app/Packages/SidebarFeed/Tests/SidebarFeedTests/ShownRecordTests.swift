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
    let unnamed = sidebarRows(snapshot, expanded: [id], shown: [snapshot.client.pane: .unnamed])
    #expect(unnamed.filter(\.focused).map(\.id) == [id])
    #expect(unnamed.first?.recordActivation == .root)
    // A cold page has no shown record: the pane row still picks the Inbox, else the load restores the saved topic.
    #expect(rows.first?.recordActivation == .root)

    let removed = makeSnapshot([pane(0, lifecycle: koaAgent(), records: [.idle(.init(id: "a", selectable: true))])])
    let stale = sidebarRows(removed, expanded: [id], shown: [snapshot.client.pane: .record("b")])
    #expect(stale.filter(\.focused).map(\.id) == [id])
}
