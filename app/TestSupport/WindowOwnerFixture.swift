import AppKit
import KidoPairing
import KoClientKit
import KoModel
import SidebarFeed
@testable import Kido

@MainActor extension WindowOwner {
    func testReceiveDirectoryAndWindow(_ snapshot: Snapshot) {
        connection.testDirectoryModel = KoModel(instance: snapshot.serverInstance.description, layout: .init(layout: .init(sessions: []), revision: 0), now: snapshot.clock.now, outline: [], panes: snapshot.sessions.flatMap { $0.nodes.flatMap(\.items).map(\.pane) }, runtimes: [], selection: .init())
        testReceive(snapshot)
    }
}

@MainActor func privateOwner(host: Kido.Host, connection shared: Connection? = nil, identities: IdentityStore? = nil, probeTLS: @escaping @Sendable (KoEndpoint, TimeInterval) async -> KoClient.Probe = { endpoint, timeout in await Task.detached { KoClient.probe(endpoint: endpoint, within: timeout) }.value }, runtime: GhosttyRuntime, start: Bool = true, cause: WindowOwner.DialCause = .launch, preferences: UserDefaults? = nil, openBrowser: @escaping (URL) -> Void = { _ in }) -> WindowOwner {
    let connection = shared ?? Connection(host: host, identities: identities, probeTLS: probeTLS)
    let owner = WindowOwner(connection: connection, runtime: runtime, cause: cause, preferences: preferences, openBrowser: openBrowser)
    let changed = connection.changed
    connection.changed = { [weak owner] in changed(); owner?.connectionChanged() }
    owner.onClose = { if shared == nil { connection.close() } }
    if start { owner.begin(cause) }
    return owner
}
