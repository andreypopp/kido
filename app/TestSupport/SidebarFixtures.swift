import AppKit
import KoModel
import SidebarFeed
@testable import Kido

func fixtureScope(_ snapshot: Snapshot?) -> SidebarScope? {
    snapshot.map { snapshot in
        let windows = snapshot.sessions.first { $0.id == snapshot.client.session }?.nodes.map(\.window) ?? []
        return SidebarScope(session: snapshot.client.session, presentation: .selected(window: snapshot.client.window, pane: snapshot.client),
                            windows: windows.reduce(into: []) { if !$0.contains($1) { $0.append($1) } })
    }
}

func sidebarRows(_ snapshot: Snapshot?, expanded: Set<SidebarRow.ID> = []) -> [SidebarRow] {
    SidebarFeed.sidebarRows(snapshot, scope: fixtureScope(snapshot), expanded: expanded)
}

@MainActor extension SidebarView {
    func setExpanded(_ id: SidebarRow.ID, _ expanded: Bool) { if let target = visualTarget { setExpanded(target, id, expanded) } }
    func press(_ id: SidebarRow.ID) { if let row = visualRows.first(where: { $0.id == id }) { visualJump(row) } }
    func beginClosing(_ row: SidebarRow) { if let target = visualTarget { beginClosing(target, row) } }
    func isClosing(_ id: SidebarRow.ID) -> Bool { visualTarget.map { isClosing($0, id) } ?? false }
    func showFixture(_ snapshot: Snapshot?, expanded: Set<SidebarRow.ID> = [], shown: [PaneID: ShownRecord] = [:]) {
        self.shown = { _ in shown }
        let target = snapshot.map { snapshot in
            SessionMenuRow.Target(place: visualTarget?.place ?? UUID(uuidString: "00000000-0000-0000-0000-000000000001")!, instance: snapshot.serverInstance, session: snapshot.client.session)
        }
        show(.current(.init(target: target, snapshot: snapshot, scope: fixtureScope(snapshot), projection: PaneProjection(snapshot))))
        visualExpand(expanded)
        var responder: NSResponder? = self
        while let current = responder {
            if let sidebar = current as? Sidebar {
                sidebar.updateSession(snapshot.map { SessionModel(fixture: $0) } ?? SessionModel())
                break
            }
            responder = current.nextResponder
        }
    }
}
