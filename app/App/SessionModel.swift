import KoModel
import SidebarFeed
import PaneGeometry

// A move of the sidebar and the tabs, as SessionModel.select and the sidebar ask for it.
enum Navigation: Equatable {
    case switchWindow(next: Bool), switchSession(next: Bool)
    case jump(Snapshot.Position), selectWindow(SessionID, WindowID), selectSession(SessionID)
    case releaseSideFocus
}

enum SelectionFocus { case pane, sidebar }

enum WindowStep {
    case next, previous, last
    case number(Int)
}

struct SessionModel: Equatable {
    struct Session: Equatable {
        let id: SessionID
        let name: String
        var window: WindowID
        let windowCount: Int
    }
    struct Window: Equatable {
        let id: WindowID
        let name: String
    }
    struct Tab: Equatable {
        let id: WindowID
        let name: String
        let active: Bool
        let status: SidebarRow.Status
    }

    var sessions: [Session] = []
    var session: SessionID?
    var windows: [Window] = []
    var window: WindowID?

    var title: String {
        let session = sessions.first { $0.id == self.session }?.name ?? "Kido"
        guard let window = windows.first(where: { $0.id == self.window }) else { return session }
        return "\(session) — \(window.name)"
    }

    func navigation(_ snapshot: Snapshot?, activePanes: [WindowID: PaneID] = [:]) -> (model: SessionModel, tabs: [Tab]) {
        let projection = sidebarWindows(snapshot, projection: PaneProjection(snapshot), session: session, surviving: Set(windows.map(\.id)), activePanes: activePanes)
        var model = self
        model.sessions = arranged(sessions, by: snapshot?.sessions.map(\.id) ?? [], \.id)
        model.windows = arranged(windows, by: projection.order, \.id)
        return (model, model.windows.map { Tab(id: $0.id, name: projection.labels[$0.id] ?? $0.name, active: $0.id == window,
                                              status: projection.statuses[$0.id] ?? .quiet) })
    }

    func select(_ step: WindowStep) -> Navigation? {
        switch step {
        case .next: return .switchWindow(next: true)
        case .previous: return .switchWindow(next: false)
        default: break
        }
        guard let session, !windows.isEmpty else { return nil }
        let target: WindowID? = switch step {
        case .next, .previous: nil
        case .last: windows.last?.id
        case .number(let n): windows[max(0, min(n, windows.count) - 1)].id
        }
        return target.map { .selectWindow(session, $0) }
    }
}

extension SessionModel {
    #if KIDO_VISUAL || KIDO_STRESS
    init(fixture snapshot: Snapshot) {
        let tiled = snapshot.tiledSessions
        sessions = tiled.compactMap { session in
            session.nodes.first.map { Session(id: session.id, name: session.name, window: $0.window, windowCount: session.nodes.count) }
        }
        session = snapshot.client.session
        window = snapshot.client.window
        windows = tiled.first { $0.id == session }?.nodes.map { Window(id: $0.window, name: "Window \($0.window.number)") } ?? []
    }
    #endif

    init(_ model: KoModel) {
        sessions = model.layout.layout.sessions.compactMap { session in
            session.windows.first.map { Session(id: session.id, name: session.name, window: $0.id, windowCount: session.windows.count) }
        }
        let current = model.current
        session = current?.session.id
        windows = current?.session.windows.map { Window(id: $0.id, name: $0.name) } ?? []
        window = current?.window.id
    }
}
