import Foundation
import KoModel

public struct Snapshot: Equatable, Sendable {
    public struct Position: Codable, Equatable, Sendable {
        public let session: SessionID
        public let window: WindowID
        public let pane: PaneID

        public init(session: SessionID, window: WindowID, pane: PaneID) {
            self.session = session
            self.window = window
            self.pane = pane
        }
    }

    public struct Clock: Equatable, Sendable {
        public let now: Int
        public let local: Int
        public init(now: Int, local: Int) { self.now = now; self.local = local }
    }

    public var clock: Clock
    public var client: Position
    public var serverInstance: ServerInstance
    public var sessions: [SessionNodes]
    public init(clock: Clock, client: Position, serverInstance: ServerInstance, sessions: [SessionNodes]) {
        self.clock = clock
        self.client = client
        self.serverInstance = serverInstance
        self.sessions = sessions
    }

    public var promptPanes: [(session: SessionID, pane: PaneID, agent: Bool)] {
        sessions.flatMap { session in
            session.items.map { (session: session.id, pane: $0.id, agent: $0.isAgent) }
        }
    }
}

public struct ServerInstance: Codable, Hashable, Sendable, CustomStringConvertible {
    public let description: String
    public init(_ description: String) {
        self.description = description
    }
    public init(from decoder: Decoder) throws {
        description = try decoder.singleValueContainer().decode(String.self)
    }
    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(description)
    }
}

public enum SessionNodes: Equatable, Sendable {
    case open(id: SessionID, name: String, nodes: [Node], floats: [Item] = [])
    case closed(id: SessionID, name: String)

    public init(id: SessionID, name: String, nodes: [Node]) {
        self = .open(id: id, name: name, nodes: nodes, floats: [])
    }
    public var id: SessionID {
        switch self { case .open(let id, _, _, _), .closed(let id, _): id }
    }
    public var name: String {
        get { switch self { case .open(_, let name, _, _), .closed(_, let name): name } }
        set {
            switch self {
            case .open(let id, _, let nodes, let floats): self = .open(id: id, name: newValue, nodes: nodes, floats: floats)
            case .closed(let id, _): self = .closed(id: id, name: newValue)
            }
        }
    }
    public var nodes: [Node] {
        switch self { case .open(_, _, let nodes, _): nodes; case .closed: [] }
    }
    public var floats: [Item] {
        switch self { case .open(_, _, _, let floats): floats; case .closed: [] }
    }
    public var items: [Item] { nodes.flatMap(\.items) + floats }
}

public enum Node: Equatable, Sendable {
    case window(Window)
    case item(Item, WindowID)

    public struct Window: Equatable, Sendable {
        public var id: WindowID
        public var window: WindowID { id }
        public var children: [Item]
        public init(id: WindowID, children: [Item]) {
            self.id = id
            self.children = children
        }
    }
    public var id: String {
        switch self { case .window(let w): w.id.description; case .item(let i, _): i.id.description }
    }
    public var items: [Item] {
        switch self { case .window(let w): w.children; case .item(let i, _): [i] }
    }
}

extension Array where Element == Node {
    mutating func appendGrouped(_ item: Item, window: WindowID) {
        switch last {
        case .item(let previous, let id) where id == window:
            self[count - 1] = .window(.init(id: window, children: [previous, item]))
        case .window(var group) where group.id == window:
            group.children.append(item)
            self[count - 1] = .window(group)
        default: append(.item(item, window))
        }
    }
}

public struct Item: Equatable, Sendable {
    public var pane: KoSchema.PaneJson
    public var id: PaneID { pane.id }
    public var runtime: RuntimeMark?
    public var people: [PersonMark]

    public init(pane: KoSchema.PaneJson, runtime: RuntimeMark? = nil, people: [PersonMark] = []) {
        self.pane = pane
        self.runtime = runtime
        self.people = people
    }

    public var lifecycle: Lifecycle {
        if let dead = pane.dead {
            return pane.close == .onExit ? .lingering(dead.cause) : .ended(dead.cause)
        }
        return .live(pane.status?.kind ?? .host(.init(pane: .terminal(.init(phase: .unknown, report: nil)))))
    }
}

public enum Lifecycle: Equatable, Sendable {
    case live(KoSchema.Live)
    case ended(KoSchema.Cause)
    case lingering(KoSchema.Cause)
}
