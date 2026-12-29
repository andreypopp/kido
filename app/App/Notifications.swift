import AppKit
import KoModel
import SidebarFeed
import UserNotifications

@MainActor protocol NotificationPoster: AnyObject {
    func post(_ notice: Notice)
    func withdraw(_ keys: [NoticeKey])
    func withdrawAll()
    func authorize()
    func setBadgeCount(_ count: Int)
}

@MainActor final class SystemNotifications: NSObject, NotificationPoster, UNUserNotificationCenterDelegate {
    private var loggedFailure = false
    private var lastBadgeCount: Int?
    var click: (NoticeTarget) -> Void = { _ in }
    var failure: (String) -> Void = { _ in }

    func install() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.setNotificationCategories([
            UNNotificationCategory(identifier: "waiting", actions: [], intentIdentifiers: [], hiddenPreviewsBodyPlaceholder: "Waiting for input", options: []),
            UNNotificationCategory(identifier: "failed", actions: [], intentIdentifiers: [], hiddenPreviewsBodyPlaceholder: "Failed", options: []),
        ])
    }

    private func failed(_ message: String) {
        guard !loggedFailure else { return }
        loggedFailure = true
        note("notifications: \(message)")
        failure(message)
    }

    func post(_ notice: Notice) {
        let content = UNMutableNotificationContent()
        content.title = notice.title
        content.subtitle = notice.subtitle
        content.body = notice.body
        content.threadIdentifier = notice.target.host
        content.categoryIdentifier = notice.kind.rawValue
        content.sound = .default
        guard let target = try? JSONEncoder().encode(notice.target) else { return }
        content.userInfo = ["target": target]
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "\(notice.key.connection)|\(notice.key.pane)", content: content, trigger: nil)) { error in
            if let error { Task { @MainActor in self.failed(error.localizedDescription) } }
        }
    }

    func withdraw(_ keys: [NoticeKey]) {
        guard !keys.isEmpty else { return }
        let identifiers = keys.map { "\($0.connection)|\($0.pane)" }
        UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: identifiers)
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: identifiers)
    }

    func withdrawAll() {
        UNUserNotificationCenter.current().removeAllPendingNotificationRequests()
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
    }

    func setBadgeCount(_ count: Int) {
        guard lastBadgeCount != count else { return }
        lastBadgeCount = count
        UNUserNotificationCenter.current().setBadgeCount(count) { error in
            if let error { Task { @MainActor in self.failed(error.localizedDescription) } }
        }
    }

    func authorize() {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            if settings.authorizationStatus == .denied {
                Task { @MainActor in self.failed("authorization denied") }
            } else if settings.authorizationStatus == .notDetermined {
                UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, error in
                    if !granted || error != nil {
                        Task { @MainActor in self.failed(error?.localizedDescription ?? "authorization denied") }
                    }
                }
            }
        }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([])
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        if let data = response.notification.request.content.userInfo["target"] as? Data,
           let target = try? JSONDecoder().decode(NoticeTarget.self, from: data) {
            Task { @MainActor in self.click(target) }
        }
        completionHandler()
    }
}

@MainActor final class RecordedNotifications: NotificationPoster {
    var posts: [Notice] = []
    var withdrawals: [NoticeKey] = []
    var withdrawAllCalls = 0
    var authorizeCalls = 0
    var badgeCount = 0
    func post(_ notice: Notice) { posts.append(notice) }
    func withdraw(_ keys: [NoticeKey]) { withdrawals += keys }
    func withdrawAll() { withdrawAllCalls += 1 }
    func authorize() { authorizeCalls += 1 }
    func setBadgeCount(_ count: Int) { badgeCount = count }
}

@MainActor final class Notifier: NSObject {
    #if KIDO_VISUAL || KIDO_STRESS
    static let shared = Notifier(poster: RecordedNotifications())
    #else
    static let shared = Notifier(poster: background ? RecordedNotifications() : SystemNotifications())
    #endif
    let poster: NotificationPoster
    private var state = NotifierState()
    private let owners = NSHashTable<WindowOwner>.weakObjects()
    private let connections = NSHashTable<Connection>.weakObjects()
    private var authorized = false
    private var pendingFailure: String?

    func failed(_ message: String) {
        pendingFailure = message
        deliverFailure(in: NSApp.keyWindow)
    }

    @objc private func becameKey(_ notification: Notification) { deliverFailure(in: notification.object as? NSWindow) }

    private func deliverFailure(in window: NSWindow?) {
        guard let message = pendingFailure,
              let owner = owners.allObjects.first(where: { $0.alive && $0.owns(window) }) else { return }
        pendingFailure = nil
        owner.notices.show("Kido could not post a notification", message)
    }

    init(poster: NotificationPoster) {
        self.poster = poster
        super.init()
        NotificationCenter.default.addObserver(self, selector: #selector(becameKey), name: NSWindow.didBecomeKeyNotification, object: nil)
    }

    func connected() {
        guard !authorized else { return }
        authorized = true
        poster.authorize()
    }

    func register(_ owner: WindowOwner) { owners.add(owner) }

    func register(_ connection: Connection) { connections.add(connection) }

    func update(host: Host) {
        let windows = owners.allObjects.filter { $0.alive && $0.host == host }
        let shown = Set(windows.flatMap(\.attendedPanes))
        for connection in connections.allObjects where connection.host == host {
            poster.withdraw(state.acknowledge(connection: connection.id.uuidString, shown: shown).withdraw)
            guard let model = connection.model,
                  !model.panes.contains(where: { $0.dead == nil && $0.status == nil }) else { continue }
            let effects = state.step(connection: connection.id.uuidString, host: host.clipboardKey,
                input: Snapshot(model: model).map { .snapshot($0) } ?? .empty(ServerInstance(model.instance)), shown: shown, appActive: NSApp.isActive)
            poster.withdraw(effects.withdraw)
            effects.post.forEach { poster.post($0) }
        }
        poster.setBadgeCount(state.postedCount)
    }

    func attendanceChanged() {
        for host in Set(connections.allObjects.map(\.host)) { update(host: host) }
    }

    struct Seen: Equatable {
        let instance: ServerInstance
        let shown: [PaneID]
        let attending: Bool
    }

    func seen(host: Host, instance: ServerInstance) -> Seen {
        let attended = owners.allObjects.filter { $0.alive && $0.host == host && $0.displayedInstance == instance && $0.attended }
        return Seen(instance: instance, shown: Set(attended.flatMap(\.attendedPanes)).sorted { $0.number < $1.number }, attending: !attended.isEmpty)
    }

    func observeSeen(host: Host) {
        for owner in owners.allObjects where owner.alive && owner.host == host { owner.observeSeen() }
    }

    func forget(_ owner: WindowOwner) {
        owners.remove(owner)
        observeSeen(host: owner.host)
        update(host: owner.host)
    }

    func forget(_ connection: Connection) {
        connections.remove(connection)
        poster.withdraw(state.forget(connection: connection.id.uuidString).withdraw)
        poster.setBadgeCount(state.postedCount)
    }

    func withdrawAll() { poster.withdrawAll(); poster.setBadgeCount(0) }
}
