import KoModel

public struct PaneProjection: Equatable, Sendable {
    public struct Entry: Equatable, Sendable {
        public enum Placement: Equatable, Sendable { case tiled(WindowID), floating }
        let session: SessionID
        public let item: Item
        public let placement: Placement
    }
    public private(set) var placements: [PaneID: Snapshot.Position] = [:]
    public private(set) var items: [PaneID: Entry] = [:]

    public init(_ snapshot: Snapshot?) {
        let sessions = (snapshot?.sessions ?? []).filter { $0.id == snapshot?.client.session }
            + (snapshot?.sessions ?? []).filter { $0.id != snapshot?.client.session }
        for session in sessions {
            let entries: [(Item, Entry.Placement)] = session.nodes.flatMap { node in
                node.items.map { ($0, .tiled(node.window)) }
            } + session.floats.map { ($0, .floating) }
            for (item, placement) in entries where items[item.id] == nil {
                let window: WindowID? = switch placement {
                case .tiled(let id): id
                case .floating: snapshot?.client.session == session.id ? snapshot?.client.window : session.nodes.first?.window
                }
                if let window { placements[item.id] = Snapshot.Position(session: session.id, window: window, pane: item.id) }
                items[item.id] = Entry(session: session.id, item: item, placement: placement)
            }
        }
    }
}
