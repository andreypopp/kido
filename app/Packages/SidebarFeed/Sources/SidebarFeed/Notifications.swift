import Foundation
import KoModel

public struct NoticeKey: Hashable, Sendable {
    public let connection: String
    public let pane: PaneID
}

public struct NoticeTarget: Codable, Equatable, Sendable {
    public let host: String
    public let instance: ServerInstance
    public let position: Snapshot.Position
}

public struct Notice: Equatable, Sendable {
    public enum Kind: String, Sendable { case waiting, failed }
    public let kind: Kind
    public let key: NoticeKey
    public let target: NoticeTarget
    public let title: String
    public let subtitle: String
    public let body: String
}

public struct NotifierEffects: Equatable, Sendable {
    public var post: [Notice] = []
    public var withdraw: [NoticeKey] = []
}

public struct NotifierState: Equatable, Sendable {
    public enum Input: Equatable, Sendable {
        case empty(ServerInstance), snapshot(Snapshot)
    }
    private enum Reason: Equatable, Sendable { case waiting, failed }
    private enum Entry: Equatable, Sendable {
        case posted(Reason), acknowledged(Reason)
        var reason: Reason {
            switch self { case .posted(let reason), .acknowledged(let reason): reason }
        }
    }
    private struct ConnectionState: Equatable, Sendable {
        let instance: ServerInstance
        var entries: [PaneID: Entry] = [:]
    }
    private var connections: [String: ConnectionState] = [:]

    public init() {}

    public var postedCount: Int {
        connections.values.reduce(0) { count, connection in
            count + connection.entries.values.filter { if case .posted = $0 { return true }; return false }.count
        }
    }

    public mutating func forget(connection: String) -> NotifierEffects {
        var effects = NotifierEffects()
        if let state = connections.removeValue(forKey: connection) {
            for pane in state.entries.keys.sorted(by: { $0.number < $1.number }) {
                if case .posted = state.entries[pane] { effects.withdraw.append(NoticeKey(connection: connection, pane: pane)) }
            }
        }
        return effects
    }

    public mutating func acknowledge(connection: String, shown: Set<PaneID>) -> NotifierEffects {
        var effects = NotifierEffects()
        for pane in shown.sorted(by: { $0.number < $1.number }) {
            if case .posted(let reason) = connections[connection]?.entries[pane] {
                connections[connection]?.entries[pane] = .acknowledged(reason)
                effects.withdraw.append(NoticeKey(connection: connection, pane: pane))
            }
        }
        return effects
    }

    public mutating func step(connection: String, host: String, input: Input, shown: Set<PaneID>, appActive: Bool) -> NotifierEffects {
        let instance: ServerInstance
        let snapshot: Snapshot?
        switch input {
        case .empty(let value): instance = value; snapshot = nil
        case .snapshot(let value): instance = value.serverInstance; snapshot = value
        }
        let changed = connections[connection]?.instance != instance
        var effects = changed ? forget(connection: connection) : NotifierEffects()
        var state = connections[connection] ?? ConnectionState(instance: instance)
        let baseline = changed
        let positions = PaneProjection(snapshot).placements
        var present: Set<PaneID> = []
        // Visit the client's session first so linked panes get its click target and subtitle.
        let sessions = (snapshot?.sessions ?? []).filter { $0.id == snapshot?.client.session }
            + (snapshot?.sessions ?? []).filter { $0.id != snapshot?.client.session }
        func visit(_ item: Item, session: SessionNodes) {
            guard present.insert(item.id).inserted else { return }
            let key = NoticeKey(connection: connection, pane: item.id)
            let status = item.indicator.status
            let reason: Reason? = switch (item.lifecycle, item.pane.mark) {
            case (.live, .waiting): .waiting
            case (.live, .failed): item.lastCommand?.code == 130 ? nil : .failed
            default: nil
            }
            let previous = state.entries[item.id]
            guard let reason else {
                if case .posted = previous { effects.withdraw.append(key) }
                state.entries[item.id] = nil
                return
            }
            if baseline || shown.contains(item.id) || (appActive && previous?.reason != reason) {
                if case .posted = previous { effects.withdraw.append(key) }
                state.entries[item.id] = .acknowledged(reason)
                return
            }
            guard previous?.reason != reason else { return }
            let caption = item.caption
            let body: String
            switch (reason, item.lastCommand) {
            case (.waiting, _): body = caption.isEmpty ? "Waiting" : "Waiting: " + caption
            case (.failed, let exit?): body = "Exit \(exit.code): " + exit.command
            case (.failed, nil): body = caption.isEmpty ? "Failed" : "Failed: " + caption
            }
            var subtitle = session.name
            if host != "local" { subtitle = "\(String(host.dropFirst(4))) · \(subtitle)" }
            else if case .live(.ssh(let ssh)) = item.lifecycle, case .agent = ssh.pane { subtitle += " · \(ssh.destination)" }
            guard let position = positions[item.id] else { return }
            effects.post.append(Notice(kind: status == .waiting ? .waiting : .failed, key: key, target: NoticeTarget(host: host, instance: instance,
                position: position),
                title: item.rowTitle, subtitle: subtitle, body: body))
            state.entries[item.id] = .posted(reason)
        }
        for session in sessions { session.items.forEach { visit($0, session: session) } }
        for pane in state.entries.keys.sorted(by: { $0.number < $1.number }) where !present.contains(pane) {
            if case .posted = state.entries[pane] { effects.withdraw.append(NoticeKey(connection: connection, pane: pane)) }
            state.entries[pane] = nil
        }
        connections[connection] = state
        return effects
    }
}
