import Foundation
import KoModel
import SidebarFeed

struct SessionDestination: Equatable {
    enum Selection: Equatable { case session, pane(Snapshot.Position, record: String?) }
    let target: SessionMenuRow.Target
    let selection: Selection
}

enum SessionAction { case newWindow, newAgent, openWindow, rename, close, reconnect }

struct SessionSection {
    let target: SessionMenuRow.Target
    let name: String
    let place: SessionMenuRow.Place
    let presence: SessionMenuRow.Presence
    let availability: SessionMenuRow.HeaderState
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
        case session(SessionMenuRow.Target)
        case pane(SessionMenuRow.Target, SidebarRow.ID)
    }
    case session(SessionHeader)
    case pane(SessionMenuRow.Target, SidebarRow)
    var id: ID {
        switch self { case .session(let header): .session(header.target); case .pane(let target, let row): .pane(target, row.id) }
    }
    var target: SessionMenuRow.Target {
        switch self { case .session(let header): header.target; case .pane(let target, _): target }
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
    case all([SessionSection])
    var showsRuntimes: Bool { switch self { case .current: true; case .all: false } }
    var selected: SessionMenuRow.Target? {
        switch self { case .current(let current): current.target; case .all(let sections): sections.first { $0.presence == .selected }?.target }
    }
    var targets: Set<SessionMenuRow.Target> {
        switch self { case .current(let current): Set(current.target.map { [$0] } ?? []); case .all(let sections): Set(sections.map(\.target)) }
    }
    func snapshot(for target: SessionMenuRow.Target) -> Snapshot? {
        switch self { case .current(let current): current.target == target ? current.snapshot : nil; case .all(let sections): sections.first { $0.target == target }?.snapshot }
    }
    func projection(for target: SessionMenuRow.Target) -> PaneProjection {
        switch self { case .current(let current): current.projection; case .all(let sections): sections.first { $0.target == target }?.projection ?? PaneProjection(nil) }
    }
    func availability(for target: SessionMenuRow.Target) -> SessionMenuRow.HeaderState {
        switch self { case .current: .ready; case .all(let sections): sections.first { $0.target == target }?.availability ?? .recovering }
    }
    func entries(folded: Set<SessionMenuRow.Target>, expanded: [SessionMenuRow.Target: Set<SidebarRow.ID>] = [:], pending: [SessionMenuRow.Target: PendingRecordPick] = [:], captions: (SessionMenuRow.Target, [SidebarRow]) -> [SidebarRow] = { _, rows in rows }) -> [SidebarEntry] {
        switch self {
        case .current(let current):
            guard let target = current.target else { return [] }
            return captions(target, sidebarRows(current.snapshot, scope: current.scope, expanded: expanded[target] ?? [], pending: pending[target])).map { .pane(target, $0) }
        case .all(let sections):
            return sections.flatMap { section -> [SidebarEntry] in
                let rows = captions(section.target, sidebarRows(section.snapshot, scope: section.scope, expanded: expanded[section.target] ?? [], pending: pending[section.target]))
                let closed = folded.contains(section.target)
                let header = SessionHeader(target: section.target, name: section.name, place: section.place,
                                           presence: section.presence, availability: section.availability,
                                           disclosure: closed ? .folded(sidebarSessionSummary(section.snapshot, session: section.target.session)) : .open)
                return [.session(header)] + (closed ? [] : rows.map { .pane(section.target, $0) })
            }
        }
    }
}
