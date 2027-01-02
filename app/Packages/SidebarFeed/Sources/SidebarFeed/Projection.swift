import Foundation
import KoModel

extension Snapshot {
    /// The sidebar tree of the model, in the core's outline. Nil when the model holds no pane.
    public init?(model: KoModel, marks: [PaneID: RuntimeMark]? = nil) {
        guard let (session, window, pane) = model.current else { return nil }
        self.init(clock: .init(now: model.now, local: Int(clock_gettime_nsec_np(CLOCK_UPTIME_RAW))), client: Position(session: session.id, window: window.id, pane: pane), serverInstance: ServerInstance(model.instance),
                  sessions: sessionNodes(model: model, marks: marks))
    }
}

public func sessionNodes(model: KoModel, marks: [PaneID: RuntimeMark]? = nil) -> [SessionNodes] {
    Projection(model, marks: marks ?? model.runtimeMarks).sessions()
}

private struct Projection {
    let model: KoModel
    let panes: [PaneID: KoSchema.PaneJson]
    let marks: [PaneID: RuntimeMark]
    let people: [PaneID: [PersonMark]]

    init(_ model: KoModel, marks: [PaneID: RuntimeMark]) {
        self.model = model
        self.marks = marks
        people = model.peopleMarks
        panes = Dictionary(model.panes.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    }

    func sessions() -> [SessionNodes] {
        var result: [SessionNodes] = []
        var outline: [KoSchema.ItemPane] = []
        var floats: [Item] = []
        func close() {
            guard let last = result.indices.last else { return }
            switch result[last] {
            case .open(let id, let name, _, _): result[last] = .open(id: id, name: name, nodes: nodes(outline), floats: floats)
            case .closed: break
            }
            outline = []
            floats = []
        }
        for entry in model.outline {
            switch entry {
            case .session(let session):
                close()
                result.append(SessionNodes(id: session.id, name: session.name, nodes: []))
            case .closedSession(let session):
                close()
                result.append(.closed(id: session.id, name: session.name))
            case .pane(let pane): outline.append(pane)
            case .float(let entry):
                if let pane = panes[entry.id] { floats.append(item(pane)) }
            }
        }
        close()
        return result
    }

    private func item(_ pane: KoSchema.PaneJson) -> Item {
        Item(pane: pane, runtime: marks[pane.id], people: people[pane.id] ?? [])
    }

    private func nodes(_ outline: [KoSchema.ItemPane]) -> [Node] {
        var nodes: [Node] = []
        for entry in outline {
            guard let pane = panes[entry.id] else { continue }
            nodes.appendGrouped(item(pane), window: entry.window)
        }
        return nodes
    }
}
