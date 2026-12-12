import KoModel

public struct SessionOpening: Equatable, Sendable {
    private enum ID: Hashable { case hello, request(UInt64) }
    private struct Request: Equatable, Sendable {
        let session: SessionID
        let name: String
    }
    private var requests: [ID: Request] = [:]

    public init() {}

    public var latestName: String? {
        var latest: (UInt64, Request)?
        for (key, request) in requests {
            if case .request(let id) = key, latest.map({ id > $0.0 }) ?? true { latest = (id, request) }
        }
        return (latest?.1 ?? requests[.hello])?.name
    }

    public func contains(_ session: SessionID) -> Bool {
        requests.values.contains { $0.session == session }
    }

    public mutating func sent(session: SessionID, name: String, request: UInt64) {
        guard !contains(session) else { return }
        requests[.request(request)] = Request(session: session, name: name)
    }

    public mutating func disconnected() {
        requests = requests.filter { if case .hello = $0.key { true } else { false } }
    }

    public mutating func greeting(session: SessionID, name: String) {
        requests[.hello] = Request(session: session, name: name)
    }

    public mutating func selected(request: UInt64?, session: SessionID?, failed: Bool = false) -> String? {
        let id = request.map(ID.request) ?? .hello
        guard let pending = requests[id] else { return nil }
        if request == nil, !failed, pending.session != session { return nil }
        requests.removeValue(forKey: id)
        return !failed && pending.session == session ? nil : pending.name
    }
}
