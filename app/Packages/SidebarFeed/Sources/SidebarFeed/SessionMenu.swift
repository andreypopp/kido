import Foundation
import KoModel

public enum SessionMenuRow: Equatable, Sendable {
    public struct Target: Equatable, Hashable, Sendable {
        public let place: UUID
        public let instance: ServerInstance
        public let session: SessionID

        public init(place: UUID, instance: ServerInstance, session: SessionID) {
            self.place = place
            self.instance = instance
            self.session = session
        }
    }

    public struct Directory: Sendable {
        public let instance: ServerInstance
        public let sessions: [SessionNodes]

        public init(instance: ServerInstance, sessions: [SessionNodes]) {
            self.instance = instance
            self.sessions = sessions
        }
    }

    public struct Group: Sendable {
        let id: UUID
        let place: Place
        let directory: Directory?
        let state: HeaderState

        public init(id: UUID, place: Place, directory: Directory?, state: HeaderState = .ready) {
            self.id = id
            self.place = place
            self.directory = directory
            self.state = state
        }
    }

    public enum Place: Equatable, Sendable {
        case local
        case remote(String)
    }

    public enum Command: Equatable, Sendable {
        case rename
        case close
    }

    public enum HeaderState: Equatable, Sendable { case ready, recovering, needsUser(String) }
    public enum HostState: Equatable, Sendable { case idle, connecting, failed(String) }
    public enum Availability: Equatable, Sendable { case ready, outage }
    public enum Presence: Equatable, Sendable {
        case unshown, selected, elsewhere, closed
        public var offersNewWindow: Bool { self == .unshown || self == .closed }
    }
    public struct RecentHost: Sendable {
        let key: String
        let name: String
        let state: HostState
        public init(key: String, name: String, state: HostState) {
            self.key = key
            self.name = name
            self.state = state
        }
    }
    public enum HeaderControl: Equatable, Sendable { case create, connecting, reconnect(String) }

    case header(UUID, Place, HeaderControl)
    case session(Target, String, presence: Presence, availability: Availability = .ready)
    case host(String, String, HostState)
    case connectRemote
    case hostSeparator
    case separator
    case command(Command)
}

public func sessionMenuRows(
    groups: [SessionMenuRow.Group], selected: SessionMenuRow.Target?, elsewhere: Set<SessionMenuRow.Target>, recent: [SessionMenuRow.RecentHost] = []
) -> [SessionMenuRow] {
    groups.flatMap { group -> [SessionMenuRow] in
        let control: SessionMenuRow.HeaderControl = switch group.state {
        case .ready: .create
        case .recovering: .connecting
        case .needsUser(let reason): .reconnect(reason)
        }
        guard let directory = group.directory else {
            return [.header(group.id, group.place, group.state == .ready ? .connecting : control)]
        }
        var open: [SessionNodes] = [], closed: [SessionNodes] = []
        for session in directory.sessions {
            switch session { case .open: open.append(session); case .closed: closed.append(session) }
        }
        return [.header(group.id, group.place, control)] + (open + closed).map { session in
            let target = SessionMenuRow.Target(place: group.id, instance: directory.instance, session: session.id)
            return .session(target, session.name, presence: { if case .closed = session { return .closed }; return target == selected ? .selected : elsewhere.contains(target) ? .elsewhere : .unshown }(), availability: group.state == .ready ? .ready : .outage)
        }
    } + [.hostSeparator] + recent.map { .host($0.key, $0.name, $0.state) } + [.connectRemote, .separator, .command(.rename), .command(.close)]
}
