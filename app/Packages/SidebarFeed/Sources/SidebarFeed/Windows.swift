import KoModel

public enum CloseTarget: Equatable, Sendable {
    case pane(PaneID), window(WindowID), session(SessionID)
}

public enum CloseScope: Equatable, Sendable {
    case panes(count: Int, running: Int)
    case savedSession

    public var panes: Int { switch self { case .panes(let count, _): count; case .savedSession: 0 } }
    var running: Int { switch self { case .panes(_, let running): running; case .savedSession: 0 } }
    public var ask: Bool { switch self { case .panes(_, let running): running > 0; case .savedSession: true } }
}

// One line, with the middle of a long name cut so that the title stays at 40 characters.
public func closeTitle(_ name: String) -> String {
    let line = name.split(whereSeparator: \.isNewline).joined(separator: " ")
    let shown = line.count > 40 ? line.prefix(19) + "…" + line.suffix(20) : Substring(line)
    return "Close “\(shown)”?"
}

public func closeScope(_ projection: PaneProjection, target: CloseTarget, delegating: Bool = true) -> CloseScope {
    let items = projection.items
    var children: [PaneID: [PaneID]] = [:]
    var pending: [PaneID] = []
    for (id, entry) in items {
        if let parent = entry.item.pane.parent { children[parent, default: []].append(id) }
        let matches = switch target {
        case .pane(let pane): id == pane
        case .window(let window): entry.placement == .tiled(window)
        case .session(let session): entry.session == session
        }
        if matches { pending.append(id) }
    }
    var seen: Set<PaneID> = []
    var running = 0
    while let id = pending.popLast() {
        guard seen.insert(id).inserted, let entry = items[id] else { continue }
        let delegated: Bool = if case .pane(let pane) = target { delegating && pane == id && entry.item.acceptsRootClose } else { false }
        if case .live = entry.item.lifecycle, !entry.item.closesQuietly, !delegated { running += 1 }
        pending.append(contentsOf: children[id] ?? [])
    }
    return .panes(count: seen.count, running: running)
}

public struct WindowProjection: Equatable, Sendable {
    public var statuses: [WindowID: SidebarRow.Status] = [:]
    public var labels: [WindowID: String] = [:]
    public var order: [WindowID] = []
    public var people: [WindowID: [PersonMark]] = [:]
    public init() {}
}

public func sidebarWindows(_ snapshot: Snapshot?, projection: PaneProjection, session: SessionID?, surviving: Set<WindowID>, activePanes: [WindowID: PaneID] = [:]) -> WindowProjection {
    var result = WindowProjection()
    result.order = snapshot?.sessions.first { $0.id == session }?.nodes.map(\.window).filter { surviving.contains($0) } ?? []
    for (id, entry) in projection.items where entry.session == session {
        let item = entry.item
        guard case .tiled(let window) = entry.placement else { continue }
        if activePanes[window] == id {
            result.labels[window] = item.rowTitle
        }
        guard surviving.contains(window) else { continue }
        result.statuses[window] = (result.statuses[window] ?? .quiet).mergingTabStatus(item.indicator.status)
        result.people[window, default: []] += item.people
    }
    result.people = result.people.mapValues(peopleMerged)
    return result
}
