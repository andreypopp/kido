import SidebarFeed

extension SessionNodes {
    var openName: String {
        get { name }
        set {
            guard case .open(let id, _, let nodes, let floats) = self else { preconditionFailure("The fixture session must be open") }
            self = .open(id: id, name: newValue, nodes: nodes, floats: floats)
        }
    }

    var openNodes: [SidebarFeed.Node] {
        get { nodes }
        set {
            guard case .open(let id, let name, _, let floats) = self else { preconditionFailure("The fixture session must be open") }
            self = .open(id: id, name: name, nodes: newValue, floats: floats)
        }
    }
}
