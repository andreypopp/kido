public typealias KoModel = KoSchema.ModelJson

extension KoSchema.Live {
    public var local: KoSchema.Local? {
        switch self {
        case .host(let host): host.pane
        case .runtime(let runtime): runtime.pane
        case .ssh: nil
        }
    }
}

extension KoSchema.Window {
    public var panes: [PaneID] {
        func leaves(_ node: KoSchema.LeafNode) -> [PaneID] {
            switch node {
            case .leaf(let leaf): [leaf.pane]
            case .split(let split): split.children.flatMap(leaves)
            }
        }
        return leaves(tree)
    }
}

extension KoSchema.ModelJson {
    public func pane(_ id: PaneID) -> KoSchema.PaneJson? { panes.first { $0.id == id } }

    // The client's pane, else the selected session (else the first one), its selected window (else the
    // first one) and that window's focus.
    public var current: (session: KoSchema.OpenSession, window: KoSchema.Window, pane: PaneID)? {
        let sessions = layout.layout.openSessions
        if let pane = selection.pane, let (session, place) = layout.layout.locate(pane) {
            let window: KoSchema.Window?
            switch place {
            case .tiled(let tiled): window = tiled
            case .float: window = session.windows.first { $0.id == selection.window } ?? session.windows.first
            }
            if let window { return (session, window, pane) }
        }
        guard let session = sessions.first(where: { $0.id == selection.session }) ?? sessions.first,
              let window = session.windows.first(where: { $0.id == selection.window }) ?? session.windows.first else { return nil }
        return (session, window, window.focus)
    }
}

extension KoSchema.Session {
    public var id: SessionID {
        switch self { case .open(let session): session.id; case .closed(let session): session.id }
    }
    public var name: String {
        switch self { case .open(let session): session.name; case .closed(let session): session.name }
    }
}

extension KoSchema.Layout {
    public func sessionEntry(_ id: SessionID) -> KoSchema.Session? { sessions.first { $0.id == id } }
    public var closedSessions: Set<SessionID> {
        Set(sessions.compactMap { if case .closed(let session) = $0 { session.id } else { nil } })
    }
    public var openSessions: [KoSchema.OpenSession] {
        sessions.compactMap { if case .open(let session) = $0 { session } else { nil } }
    }
    public var windows: [KoSchema.Window] { openSessions.flatMap(\.windows) }
    public func session(_ id: SessionID) -> KoSchema.OpenSession? { openSessions.first { $0.id == id } }
    public func window(_ id: WindowID) -> KoSchema.Window? {
        for case .open(let session) in sessions {
            if let window = session.windows.first(where: { $0.id == id }) { return window }
        }
        return nil
    }

    public enum Place: Equatable, Sendable {
        case tiled(KoSchema.Window), float(KoSchema.Float)
    }

    public func locate(_ pane: PaneID) -> (session: KoSchema.OpenSession, place: Place)? {
        for session in openSessions {
            if let window = session.windows.first(where: { $0.panes.contains(pane) }) { return (session, .tiled(window)) }
            if let float = session.floats.first(where: { $0.pane == pane }) { return (session, .float(float)) }
        }
        return nil
    }
}
