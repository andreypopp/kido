import AppKit
import PaneGeometry
import SidebarFeed

@MainActor final class SessionMenus: NSObject, NSMenuItemValidation {
    var send: (Navigation) -> Void = { _ in }
    var canSend: () -> Bool = { true }
    var rename: () -> Void = {}
    var close: () -> Void = {}
    var create: () -> Void = {}
    let window = NSMenu(title: "Window")
    let session = NSMenu(title: "Session")
    let picker = NSMenu(title: "Sessions")

    private let zoom = NSMenuItem(title: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")

    func updatePicker(_ model: SessionModel) {
        picker.items = model.sessions.map { s in
            let entry = item(s.name, "", .selectSession(s.id))
            let title = NSMutableAttributedString(string: s.name + "  ")
            title.append(NSAttributedString(string: "\(s.windowCount)", attributes: [.foregroundColor: Chrome.inkSecondary]))
            entry.attributedTitle = title
            entry.state = s.id == model.session ? .on : .off
            return entry
        }
        picker.addItem(.separator())
        for (title, action) in [("New Session", #selector(createItem)), ("Rename Session…", #selector(renameItem)), ("Close Session", #selector(closeItem))] {
            let item = picker.addItem(withTitle: title, action: action, keyEquivalent: "")
            item.target = self
        }
    }

    func update(_ model: SessionModel) {
        window.items = [
            item("Next Window", "}", .switchWindow(next: true)),
            item("Previous Window", "{", .switchWindow(next: false)),
            .separator(),
        ] + model.windows.enumerated().map { n, w in
            let entry = item(w.name, n < 9 ? "\(n + 1)" : "", model.select(.number(n + 1)))
            entry.state = w.id == model.window ? .on : .off
            return entry
        } + [.separator(), zoom]
        session.items = [
            item("Next Session", "]", .switchSession(next: true), [.command, .option]),
            item("Previous Session", "[", .switchSession(next: false), [.command, .option]),
            .separator(),
        ] + model.sessions.map { s in
            let entry = item(s.name, "", .selectSession(s.id))
            entry.state = s.id == model.session ? .on : .off
            return entry
        }
        session.addItem(.separator())
        for (title, action) in [("Rename Session…", #selector(renameItem)), ("Close Session", #selector(closeItem))] {
            let item = session.addItem(withTitle: title, action: action, keyEquivalent: "")
            item.target = self
        }
    }

    @objc func createItem() { if CommandScope.mainWindow.isAvailable && canSend() { create() } }
    @objc func renameItem() { if CommandScope.mainWindow.isAvailable && canSend() { rename() } }
    @objc func closeItem() { if CommandScope.mainWindow.isAvailable && canSend() { close() } }

    private func item(
        _ title: String, _ key: String, _ command: Navigation?, _ modifiers: NSEvent.ModifierFlags = .command
    ) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: #selector(run(_:)), keyEquivalent: key)
        item.keyEquivalentModifierMask = modifiers
        item.target = self
        item.representedObject = command
        return item
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool { CommandScope(item).isAvailable && canSend() }

    @objc func run(_ sender: NSMenuItem) {
        guard CommandScope(sender).isAvailable, canSend(), let command = sender.representedObject as? Navigation else { return }
        send(command)
    }
}
