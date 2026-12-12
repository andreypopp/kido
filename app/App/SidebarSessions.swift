import Foundation
import KoModel
import SidebarFeed

struct SessionDestination: Equatable {
    enum Selection: Equatable { case session, pane(Snapshot.Position, record: String?) }
    let target: SessionMenuRow.Target
    let selection: Selection
}

enum SessionAction { case open, newWindow, newAgent, openWindow, rename, close, reconnect }

enum LocationAction { case connect(Host), reconnect(UUID), create(UUID), disconnect(UUID), removeRecent(Host) }

struct LocationHeader: Equatable {
    let host: Host
    let connection: UUID
    let name: String
    let state: SessionMenuRow.HeaderState
}

struct RecentLocation: Equatable {
    let host: Host
    let name: String
    let state: SessionMenuRow.HostState
}

enum SidebarSection {
    case local(UUID, SessionMenuRow.HeaderState, [SessionSection])
    case location(LocationHeader, [SessionSection])
    case recent(RecentLocation)
    var sessions: [SessionSection] {
        switch self { case .local(_, _, let sessions), .location(_, let sessions): sessions; case .recent: [] }
    }
}

struct SessionSection {
    let target: SessionMenuRow.Target
    let name: String
    let place: SessionMenuRow.Place
    let presence: SessionMenuRow.Presence
    let snapshot: Snapshot
    let scope: SidebarScope
    let projection: PaneProjection
}

struct SessionHeader: Equatable {
    enum Disclosure: Equatable { case open, folded([SidebarRow.HiddenChild]) }
    let target: SessionMenuRow.Target
    let name: String
    let place: SessionMenuRow.Place
    let presence: SessionMenuRow.Presence
    let availability: SessionMenuRow.HeaderState
    let disclosure: Disclosure
}

enum SidebarEntry: Equatable {
    enum ID: Hashable {
        case location(Host)
        case newSession
        case session(SessionMenuRow.Target)
        case pane(SessionMenuRow.Target, SidebarRow.ID)
    }
    case location(LocationHeader)
    case newSession(UUID)
    case recent(RecentLocation)
    case session(SessionHeader)
    case pane(SessionMenuRow.Target, SidebarRow)
    var id: ID {
        switch self {
        case .newSession: .newSession
        case .location(let location): .location(location.host)
        case .recent(let location): .location(location.host)
        case .session(let header): .session(header.target)
        case .pane(let target, let row): .pane(target, row.id)
        }
    }
}

enum SidebarContent {
    struct Current {
        let target: SessionMenuRow.Target?
        let snapshot: Snapshot?
        let scope: SidebarScope?
        let projection: PaneProjection
    }
    case current(Current)
    case all([SidebarSection])
    var showsRuntimes: Bool { switch self { case .current: true; case .all: false } }
    var selected: SessionMenuRow.Target? {
        switch self { case .current(let current): current.target; case .all(let sections): sections.lazy.flatMap(\.sessions).first { $0.presence == .selected }?.target }
    }
    var targets: Set<SessionMenuRow.Target> {
        switch self { case .current(let current): Set(current.target.map { [$0] } ?? []); case .all(let sections): Set(sections.lazy.flatMap(\.sessions).map(\.target)) }
    }
    func snapshot(for target: SessionMenuRow.Target) -> Snapshot? {
        switch self { case .current(let current): current.target == target ? current.snapshot : nil; case .all(let sections): sections.lazy.flatMap(\.sessions).first { $0.target == target }?.snapshot }
    }
    func projection(for target: SessionMenuRow.Target) -> PaneProjection {
        switch self { case .current(let current): current.projection; case .all(let sections): sections.lazy.flatMap(\.sessions).first { $0.target == target }?.projection ?? PaneProjection(nil) }
    }
    func availability(for target: SessionMenuRow.Target) -> SessionMenuRow.HeaderState {
        switch self { case .current: return .ready; case .all(let sections):
            for section in sections where section.sessions.contains(where: { $0.target == target }) {
                switch section { case .local(_, let state, _): return state; case .location(let header, _): return header.state; case .recent: break }
            }
            return .recovering }
    }
    func entries(folded: Set<SessionMenuRow.Target>, expanded: [SessionMenuRow.Target: Set<SidebarRow.ID>] = [:], pending: [SessionMenuRow.Target: PendingRecordPick] = [:], captions: (SessionMenuRow.Target, [SidebarRow]) -> [SidebarRow] = { _, rows in rows }) -> [SidebarEntry] {
        switch self {
        case .current(let current):
            guard let target = current.target else { return [] }
            return captions(target, sidebarRows(current.snapshot, scope: current.scope, expanded: expanded[target] ?? [], pending: pending[target])).map { .pane(target, $0) }
        case .all(let sections):
            return sections.flatMap { group -> [SidebarEntry] in
                let prefix: [SidebarEntry]
                let state: SessionMenuRow.HeaderState
                switch group {
                case .local(_, let availability, _): prefix = []; state = availability
                case .location(let header, _): prefix = [.location(header)]; state = header.state
                case .recent(let recent): return [.recent(recent)]
                }
                let suffix: [SidebarEntry] = if case .local(let connection, .ready, _) = group { [.newSession(connection)] } else { [] }
                return prefix + group.sessions.flatMap { section -> [SidebarEntry] in
                let rows = captions(section.target, sidebarRows(section.snapshot, scope: section.scope, expanded: expanded[section.target] ?? [], pending: pending[section.target]))
                let closed = folded.contains(section.target)
                let header = SessionHeader(target: section.target, name: section.name, place: section.place,
                                           presence: section.presence, availability: state,
                                           disclosure: closed ? .folded(sidebarSessionSummary(section.snapshot, session: section.target.session)) : .open)
                return [.session(header)] + (closed ? [] : rows.map { .pane(section.target, $0) })
                } + suffix
            }
        }
    }
}
