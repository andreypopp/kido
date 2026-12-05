import AppKit

@MainActor final class PanelLifecycle {
    private var observers: [NSObjectProtocol] = []
    private var localClick: Any?
    private var globalClick: Any?

    func begin(panel: NSPanel, moved: @escaping @MainActor () -> Void) {
        end()
        let center = NotificationCenter.default
        for name in [NSWindow.didBecomeKeyNotification, NSApplication.didResignActiveNotification] {
            observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak panel] notification in
                let window = notification.object as? NSWindow
                MainActor.assumeIsolated {
                    if window !== panel { moved() }
                }
            })
        }
        localClick = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown]) { [weak panel] event in
            if event.window !== panel { moved() }
            return event
        }
        globalClick = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown]) { _ in
            MainActor.assumeIsolated { moved() }
        }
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
