import AppKit

@MainActor final class PanelLifecycle {
    private var observers: [NSObjectProtocol] = []
    private var localClick: Any?
    private var globalClick: Any?

    func begin(panel: NSPanel, anchor: NSButton? = nil, moved: @escaping @MainActor () -> Void) -> @MainActor () -> Void {
        end()
        let outside: @MainActor (NSEvent?) -> Void = { [weak anchor] event in
            if let event, event.type == .leftMouseDown || event.type == .leftMouseUp, let anchor, let window = anchor.window,
               anchor.isEnabled, !anchor.isHiddenOrHasHiddenAncestor, event.window === window,
               anchor.bounds.contains(anchor.convert(event.locationInWindow, from: nil)) { return }
            moved()
        }
        let center = NotificationCenter.default
        for name in [NSWindow.didBecomeKeyNotification, NSApplication.didResignActiveNotification] {
            observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak panel] notification in
                let window = notification.object as? NSWindow
                MainActor.assumeIsolated {
                    if window !== panel { outside(NSApp.currentEvent) }
                }
            })
        }
        if let window = anchor?.window {
            observers.append(center.addObserver(forName: NSWindow.didMoveNotification, object: window, queue: .main) { _ in
                MainActor.assumeIsolated { moved() }
            })
        }
        localClick = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown]) { [weak panel] event in
            if event.window !== panel { outside(event) }
            return event
        }
        globalClick = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown]) { _ in
            MainActor.assumeIsolated { moved() }
        }
        return { outside(NSApp.currentEvent) }
    }

    func end() {
        observers.forEach { NotificationCenter.default.removeObserver($0) }
        observers = []
        if let localClick { NSEvent.removeMonitor(localClick) }
        if let globalClick { NSEvent.removeMonitor(globalClick) }
        localClick = nil
        globalClick = nil
    }
}
