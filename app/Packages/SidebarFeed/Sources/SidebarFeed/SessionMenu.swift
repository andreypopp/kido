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

        public init(id: UUID, place: Place, directory: Directory?) {
            self.id = id
            self.place = place
            self.directory = directory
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

    public enum HeaderControl: Equatable, Sendable { case create, connecting }

    case header(UUID, Place, HeaderControl)
    case session(Target, String, checked: Bool, elsewhere: Bool)
    case separator
    case command(Command)
}

public func sessionMenuRows(
    groups: [SessionMenuRow.Group], selected: SessionMenuRow.Target?, elsewhere: Set<SessionMenuRow.Target>
) -> [SessionMenuRow] {
    groups.flatMap { group -> [SessionMenuRow] in
        guard let directory = group.directory else { return [.header(group.id, group.place, .connecting)] }
        return [.header(group.id, group.place, .create)] + directory.sessions.map { session in
            let target = SessionMenuRow.Target(place: group.id, instance: directory.instance, session: session.id)
            return .session(target, session.name, checked: target == selected, elsewhere: elsewhere.contains(target))
        }
    } + [.separator, .command(.rename), .command(.close)]
}
