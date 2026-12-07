import Testing
import KoModel
@testable import SidebarFeed

@Test func pendingRecordRevealsFoldedPathImmediately() {
    let snapshot = makeSnapshot([pane(0, lifecycle: koaAgent(), records: [
        .idle(.init(id: "a", selection: .offered)),
        .idle(.init(id: "a/b", selection: .offered))
    ])])
    let pending = PendingRecordPick(pick: .init(pane: snapshot.client, record: "a/b"), snapshot: snapshot)
    let rows = SidebarFeed.sidebarRows(snapshot, scope: .init(session: snapshot.client.session, presentation: .selected(window: snapshot.client.window, pane: snapshot.client), windows: [snapshot.client.window]), expanded: [], pending: pending)
    #expect(rows.contains { $0.title == "a/b" && $0.focused })
    #expect(rows.first?.focused == false)
    #expect(rows.first?.rootPick?.record == "")
    #expect(rows.dropFirst().map(\.title) == ["a", "a/b"])
    let elsewhere = makeSnapshot([
        pane(0, lifecycle: koaAgent(), records: [.idle(.init(id: "a/b", selection: .offered))]),
        pane(1, lifecycle: koaAgent(), records: [.idle(.init(id: "a/b", selection: .offered))])
    ], client: 1)
    let awayRows = SidebarFeed.sidebarRows(elsewhere, scope: .init(session: elsewhere.client.session, presentation: .selected(window: elsewhere.client.window, pane: elsewhere.client), windows: [.init(number: 0), .init(number: 1)]), expanded: [], pending: pending)
    #expect(awayRows.filter(\.focused).map(\.id) == [.pane(.init(number: 0), .init(number: 1))])
}
