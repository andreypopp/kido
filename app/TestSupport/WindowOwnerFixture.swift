import AppKit
import KidoPairing
import KoClientKit
import KoModel
import SidebarFeed
@testable import Kido

@MainActor extension WindowOwner {
    func testReceiveDirectoryAndWindow(_ snapshot: Snapshot) {
        let sessions = snapshot.sessions.map { session in
            let windows = session.nodes.compactMap { node -> KoSchema.Window? in
                let items = node.items.filter { $0.placement == .tiled }
                guard let first = items.first else { return nil }
                let children = items.map { KoSchema.LeafNode.leaf(.init(cols: 80, pane: $0.id, rows: 24)) }
                let tree = children.count == 1 ? children[0] : .split(.init(children: children, split: .h))
                let floats = node.items.filter { $0.placement == .floating }.enumerated().map { index, item in
                    KoSchema.Float(border: false, cols: 40, pane: item.id, rows: 12, title: item.pane.title, x: 0, y: 0, z: index)
                }
                return .init(cols: 80, floats: floats, focus: first.id, id: first.window, name: "", rows: 24, tree: tree, vars: [:])
            }
            return KoSchema.Session.open(.init(id: session.id, name: session.name, vars: [:], windows: windows))
        }
        connection.testReadyDirectory(KoModel(idSpace: IDSpace(wire: "0123456789abcdef0123456789abcdef")!, instance: snapshot.serverInstance.description, layout: .init(layout: .init(sessions: sessions), revision: 0), now: snapshot.clock.now, outline: [], panes: snapshot.sessions.flatMap { $0.nodes.flatMap(\.items).map(\.pane) }, runtimes: [], selection: .init()))
        testReceive(snapshot)
    }
}

@MainActor func privateOwner(host: Kido.Host, connection shared: Connection? = nil, identities: IdentityStore? = nil, probeTLS: @escaping @Sendable (KoEndpoint, TimeInterval) async -> KoClient.Probe = { endpoint, timeout in await Task.detached { KoClient.probe(endpoint: endpoint, within: timeout) }.value }, runtime: GhosttyRuntime, start: Bool = true, cause: WindowOwner.DialCause = .launch, preferences: UserDefaults? = nil, openBrowser: @escaping (URL) -> Void = { _ in }) -> WindowOwner {
    let connection = shared ?? Connection(host: host, identities: identities, probeTLS: probeTLS)
    let owner = WindowOwner(connection: connection, runtime: runtime, cause: cause, preferences: preferences, openBrowser: openBrowser)
    owner.sidebar.list.activateDestination = { [weak owner] destination, focus in
        guard let owner, destination.target.place == owner.connection.id, destination.target.instance == owner.snapshot?.serverInstance else { return }
        owner.selectInitially(.init(instance: destination.target.instance, session: destination.target.session, selection: destination.selection, focus: focus))
    }
    owner.sidebar.list.closeRecord = { [weak owner] target, pane, record in
        guard let owner, target.place == owner.connection.id, target.instance == owner.snapshot?.serverInstance else { return }
        owner.sendRecord(.close, pane, record)
    }
    owner.sidebar.list.closePane = { [weak owner] target, row, force in
        guard let owner, target.place == owner.connection.id, target.instance == owner.snapshot?.serverInstance, let pane = row.target?.pane else { return }
        owner.confirmClose(.pane(pane), name: row.title, force: force)
    }
    owner.sidebar.list.move = { [weak owner] target, move in
        guard let owner, target.place == owner.connection.id, target.instance == owner.snapshot?.serverInstance else { return }
        owner.submit(move)
    }
    let changed = connection.changed
    owner.requestConnectionSheet = { [weak owner] connection in
        guard let owner, let claim = connection.askForSheet() else { return false }
        owner.presentConnectionSheet(connection, claim: claim)
        return true
    }
    connection.changed = { [weak owner] in
        changed()
        guard let owner else { return }
        owner.connectionChanged()
        _ = owner.requestConnectionSheet(connection)
    }
    owner.onClose = { if shared == nil { connection.close() } }
    if start { owner.begin(cause) }
    return owner
}
