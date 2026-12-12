import KoModel

extension KoSchema.Edited {
    var createdWindow: WindowID? { if case .window(let value)? = target { value.window } else { nil } }
    var createdPane: PaneID? { if case .pane(let value)? = target { value.pane } else { nil } }
}
