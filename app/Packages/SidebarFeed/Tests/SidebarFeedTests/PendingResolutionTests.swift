import Testing
import KoModel
@testable import SidebarFeed

@Test func pendingPickWaitsForFirstSelectedRecord() {
    func snapshot(_ ids: [String]) -> Snapshot {
        makeSnapshot([pane(0, records: ids.map {
            .idle(.init(id: $0, selection: .selected))
        })])
    }
    let before = snapshot(["z", "a"])
    let pick = PendingRecordPick(pick: .init(pane: before.client, record: "a"), snapshot: before)
    #expect(pick.isLive(in: before))
    #expect(!pick.isLive(in: snapshot(["a", "z"])))
}

@Test func pendingPickResolution() {
    func snapshot(_ selected: String?, client: Int = 0, ids: [String] = ["a", "b", "c"]) -> Snapshot {
        makeSnapshot([pane(0, lifecycle: koaAgent(), records: ids.map {
            .idle(.init(id: $0, selection: $0 == selected ? .selected : .offered))
        })], client: client)
    }
    let before = snapshot("a")
    let pick = PendingRecordPick(pick: .init(pane: before.client, record: "b"), snapshot: before)
    #expect(pick.isLive(in: before))
    #expect(!pick.isLive(in: snapshot("b")))
    #expect(!pick.isLive(in: snapshot("c")))
    #expect(!pick.isLive(in: snapshot(nil)))
    #expect(pick.isLive(in: snapshot("a", client: 1)))
    #expect(!pick.isLive(in: snapshot("a", ids: ["a", "c"])))
    #expect(!pick.isLive(in: makeSnapshot([])))
    #expect(!pick.isLive(in: nil))
    var restarted = before
    restarted.serverInstance = ServerInstance("different")
    #expect(!pick.isLive(in: restarted))
    let multiple = makeSnapshot([pane(0, records: [
        .idle(.init(id: "z", selection: .selected)),
        .idle(.init(id: "a", selection: .selected)),
        .idle(.init(id: "b", selection: .offered))
    ])])
    let multiplePick = PendingRecordPick(pick: .init(pane: multiple.client, record: "b"), snapshot: multiple)
    let reordered = makeSnapshot([pane(0, records: [
        .idle(.init(id: "a", selection: .selected)),
        .idle(.init(id: "z", selection: .selected)),
        .idle(.init(id: "b", selection: .offered))
    ])])
    #expect(multiplePick.isLive(in: reordered))
    let root = PendingRecordPick(pick: .init(pane: before.client, record: ""), snapshot: before)
    #expect(root.isLive(in: before))
    #expect(!root.isLive(in: snapshot(nil)))
    let rows = SidebarFeed.sidebarRows(before, scope: .init(session: before.client.session, presentation: .selected(window: before.client.window, pane: before.client), windows: [before.client.window]), expanded: [], pending: root)
    #expect(rows.first?.focused == true)
    #expect(rows.first?.rootPick == nil)
    #expect(rows.count == 1)
}
