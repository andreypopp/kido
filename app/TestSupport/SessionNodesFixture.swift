import SidebarFeed

extension SessionNodes {
    var openName: String {
        get { name }
        set {
            guard case .open(let id, _, let nodes) = self else { preconditionFailure("The fixture session must be open") }
            self = .open(id: id, name: newValue, nodes: nodes)
        }
    }

    var openNodes: [SidebarFeed.Node] {
        get { nodes }
        set {
            guard case .open(let id, let name, _) = self else { preconditionFailure("The fixture session must be open") }
            self = .open(id: id, name: name, nodes: newValue)
        }
    }
}
