import AppKit
import KidoPairing
import KoClientKit
@testable import Kido

@MainActor func privateOwner(host: Kido.Host, identities: IdentityStore? = nil, probeTLS: @escaping @Sendable (KoEndpoint, TimeInterval) async -> KoClient.Probe = { endpoint, timeout in await Task.detached { KoClient.probe(endpoint: endpoint, within: timeout) }.value }, runtime: GhosttyRuntime, start: Bool = true, cause: WindowOwner.DialCause = .launch, preferences: UserDefaults? = nil, openBrowser: @escaping (URL) -> Void = { _ in }) -> WindowOwner {
    let connection = Connection(host: host, identities: identities, probeTLS: probeTLS)
    let owner = WindowOwner(connection: connection, runtime: runtime, cause: cause, preferences: preferences, openBrowser: openBrowser)
    connection.changed = { [weak owner] in owner?.connectionChanged() }
    owner.onClose = { connection.close() }
    if start { owner.begin(cause) }
    return owner
}
