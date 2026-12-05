import AppKit
import SidebarFeed
@testable import Kido

func fixtureScope(_ snapshot: Snapshot?) -> SidebarScope? {
    snapshot.map { snapshot in
        let windows = snapshot.sessions.first { $0.id == snapshot.client.session }?.nodes.map(\.window) ?? []
        return SidebarScope(session: snapshot.client.session, window: snapshot.client.window,
                            windows: windows.reduce(into: []) { if !$0.contains($1) { $0.append($1) } })
    }
}

func sidebarRows(_ snapshot: Snapshot?, expanded: Set<SidebarRow.ID> = []) -> [SidebarRow] {
    SidebarFeed.sidebarRows(snapshot, scope: fixtureScope(snapshot), expanded: expanded)
}

@MainActor extension SidebarView {
    func showFixture(_ snapshot: Snapshot?, expanded: Set<SidebarRow.ID> = []) {
        show(snapshot, scope: fixtureScope(snapshot))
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
