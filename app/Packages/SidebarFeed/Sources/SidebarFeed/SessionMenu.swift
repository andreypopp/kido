import KoModel

public enum SessionMenuRow: Equatable, Sendable {
    public enum Place: Equatable, Sendable {
        case local
        case remote(String)
    }

    public enum Command: Equatable, Sendable {
        case rename
        case close
    }

    case header(Place)
    case session(SessionID, String, checked: Bool, elsewhere: Bool)
    case separator
    case command(Command)
}

public func sessionMenuRows(
    place: SessionMenuRow.Place, sessions: [SessionNodes],
    selected: SessionID?, elsewhere: Set<SessionID>
) -> [SessionMenuRow] {
    [.header(place)] + sessions.map {
        .session($0.id, $0.name, checked: $0.id == selected, elsewhere: elsewhere.contains($0.id))
    } + [.separator, .command(.rename), .command(.close)]
}
