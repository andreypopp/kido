import AppKit
import KidoPairing
import KoModel
import KoClientKit
import KoClient
import PaneGeometry
import SidebarFeed

@MainActor final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate, NSMenuItemValidation {
    private let preferences: UserDefaults?
    private(set) var sidebarFilter: SidebarFilter {
        didSet {
            guard sidebarFilter != oldValue else { return }
            sidebarFilter.save(to: preferences)
            for owner in owners where owner.alive { owner.sidebar.filter = sidebarFilter }
        }
    }
    private(set) var runtime: GhosttyRuntime?
    private var lifecycleObservers: [NSObjectProtocol] = []
    private(set) var owners: [WindowOwner] = []
    private(set) var connections: [Connection] = []
    private let closingConnections = DispatchGroup()
    private var keyOwners: [String] = []
    private final class MenuRequester {
        weak var owner: WindowOwner?
        init(_ owner: WindowOwner) { self.owner = owner }
    }
    private var menuRequesters: [UUID: MenuRequester] = [:]
    var reopenOwner: WindowOwner? {
        if let owner = keyOwners.lazy.compactMap({ id in self.owners.first { $0.ownerID == id && $0.alive } }).first { return owner }
        return NSApp.orderedWindows.lazy.compactMap { window in
            self.owners.first { $0.alive && $0.owns(window) }
        }.first ?? owners.first(where: \.alive)
    }
    #if KIDO_VISUAL || KIDO_STRESS
    private var rttDriver: RTTDriver?
    #endif
    private(set) lazy var voice = VoiceController(app: self)
    private let menus = SessionMenus()
    private var editMenu: NSMenu?
    private var runtimesMenu: NSMenu?
    private var signals: [DispatchSourceSignal] = []
    private var trigger: String?
    let routes: WindowRoutes
    private(set) var identities = IdentityStore(root: FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("Kido"))
    private var sentPairingTokens: Set<Data> = []
    private let paths = PathMonitor(onHint: { note($0) })

    override init() {
        routes = WindowRoutes()
        preferences = .standard
        sidebarFilter = SidebarFilter(preferences: preferences)
        super.init()
        observeRecentHosts()
    }
    private var ordinaryLaunchEvent = true
    private var pendingJumps: [Host: (target: NoticeTarget, deadline: Date)] = [:]
    private(set) var sessionMenuPanel: SessionMenuPanel?
    private var sessionMenuFocus: (owner: WindowOwner, responder: NSResponder?)?
    private var sessionMenuAnchor: SessionMenuPanel.Anchor?
    private let sessionMenuLifecycle = PanelLifecycle()
    private(set) var palettePanel: PalettePanel?
    private var pendingPrompt: PalettePrompt?
    private var paletteFocus: (owner: WindowOwner, responder: NSResponder?)?
    var commandInputWindow: NSWindow? {
        if let focus = sessionMenuFocus ?? paletteFocus { return PaneView.owner(focus.responder)?.window ?? (focus.responder as? NSView)?.window ?? focus.owner.inputWindow }
        return OwnerWindow.inputWindow
    }
    private let paletteLifecycle = PanelLifecycle()
    private var paletteBusy = false
    enum CloseReason { case dismiss, choice, moved }

    private func withPaletteBusy(_ body: () -> Void) {
        let saved = paletteBusy
        paletteBusy = true
        defer { paletteBusy = saved }
        body()
    }

    #if KIDO_VISUAL
    var testConfigureConnection: (Connection) -> Void = { _ in }
    var testAlert: ((NSAlert) -> NSApplication.ModalResponse)?
    init(runtime: GhosttyRuntime? = nil, routes: WindowRoutes = WindowRoutes(), identities: IdentityStore? = nil, preferences: UserDefaults? = nil) {
        self.preferences = preferences
        sidebarFilter = SidebarFilter(preferences: preferences)
        self.runtime = runtime
        self.routes = routes
        if let identities { self.identities = identities }
        super.init()
        observeRecentHosts()
        if let runtime { configureRuntime(runtime) }
    }
    #endif

    private func observeRecentHosts() {
        routes.recentChanged = { [weak self] in
            guard let self else { return }
            let removed = connections.filter { connection in connection.isHostAttempt && !routes.recent.entries.contains { $0.host == connection.host } }
            for connection in removed {
                connections.removeAll { $0 === connection }
                menuRequesters.removeValue(forKey: connection.id)
                owners.forEach { $0.cancelConnectionSheet(connection) }
                connection.changed = {}
                connection.directoryChanged = { _ in }
                endConnection(connection)
            }
            refreshSidebars()
            refreshSessionMenu()
            paletteStateChanged()
        }
    }

    private func configureRuntime(_ runtime: GhosttyRuntime) {
        self.runtime = runtime
        runtime.onConfigChange = { [weak self] in
            self?.owners.filter(\.alive).forEach { $0.updateColorScheme(); $0.updateAppearance() }
            self?.palettePanel?.palette.themeChanged()
            self?.voice.chat?.card.updateAppearance()
        }
        runtime.onConfigReload = { [weak self] font in self?.owners.filter(\.alive).forEach { $0.reloadConfig(font: font) } }
    }

    func applicationWillFinishLaunching(_ notification: Notification) {
        let workspace = NSWorkspace.shared.notificationCenter
        for (name, label) in [
            (NSWorkspace.willSleepNotification, "system will sleep"),
            (NSWorkspace.didWakeNotification, "system did wake"),
            (NSWorkspace.screensDidSleepNotification, "screens did sleep"),
            (NSWorkspace.screensDidWakeNotification, "screens did wake"),
            (NSWorkspace.sessionDidBecomeActiveNotification, "session became active"),
            (NSWorkspace.sessionDidResignActiveNotification, "session resigned active"),
        ] {
            lifecycleObservers.append(workspace.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                note(label)
                MainActor.assumeIsolated {
                    if name == NSWorkspace.didWakeNotification || name == NSWorkspace.screensDidWakeNotification { self?.paths.wake() }
                    self?.voice.system(name)
                }
            })
        }
        for (name, label) in [(Notification.Name.screenIsLocked, "screen locked"), (.screenIsUnlocked, "screen unlocked")] {
            lifecycleObservers.append(DistributedNotificationCenter.default().addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                note(label)
                MainActor.assumeIsolated {
                    if name == .screenIsUnlocked { self?.paths.wake() }
                    self?.voice.system(name)
                }
            })
        }
        Upload.sweepPromises(launch: true)
        ImagePreview.shared.sweep()
        if let notifications = Notifier.shared.poster as? SystemNotifications {
            notifications.click = { [weak self] in self?.route($0) }
            notifications.failure = { Notifier.shared.failed($0) }
            notifications.install()
        }
        let event = NSAppleEventManager.shared().currentAppleEvent
        ordinaryLaunchEvent = event.map { $0.eventClass == AEEventClass(kCoreEventClass) && $0.eventID == AEEventID(kAEOpenApplication) } ?? true
    }
    func application(_ application: NSApplication, open urls: [URL]) {
        for url in urls {
            do throws(Failure) { routes.connect(try Host(url: url)) }
            catch { note(error.message) }
        }
    }

    var current: WindowOwner? { owners.first { $0.alive && $0.owns(NSApp.keyWindow) } ?? (background && palettePanel == nil ? owners.first(where: \.alive) : nil) }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let isDefaultLaunch = notification.userInfo?[NSApplication.launchIsDefaultUserInfoKey] as? Bool
        paths.start()
        // AppKit marks a windowless app as terminated by TAL; no Dock reopen reached such a process (pid log, 2026-10-25).
        ProcessInfo.processInfo.disableAutomaticTermination("a Dock reopen with no window opens a Local window")
        for signal in [SIGTERM, SIGINT, SIGHUP] {
            Darwin.signal(signal, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: signal, queue: .main)
            source.setEventHandler { [weak self] in self?.quit(String(cString: strsignal(signal))) }
            source.resume()
            signals.append(source)
        }
        #if KIDO_VISUAL || KIDO_STRESS
        let pasteboard = NSPasteboard(name: .init("kido-clipboard-test-\(UUID().uuidString)"))
        #else
        let pasteboard = NSPasteboard.general
        #endif
        guard let runtime = GhosttyRuntime(pasteboard: pasteboard) else { fatalError("libghostty failed to initialise") }
        configureRuntime(runtime)
        _ = PageInspector.support
        NSApp.mainMenu = mainMenu()
        connection(for: .local).start()
        routes.ready(isDefaultLaunch: isDefaultLaunch == true && ordinaryLaunchEvent) { [weak self] in _ = self?.open($0, cause: $1) }
        #if KIDO_VISUAL || KIDO_STRESS
        let environment = ProcessInfo.processInfo.environment
        if let alias = environment["KIDO_APP_CONNECT"], let host = try? Host(alias) { routes.connect(host) }
        if let requests = environment["KIDO_APP_RTT_REQUESTS"] {
            var destination: Connection?
            rttDriver = RTTDriver(path: requests) { [weak self] in
                guard let self else { return nil }
                if destination == nil { destination = connections.first { $0.host != .local } }
                return owners.first { $0.alive && $0.connection === destination }
            }
        }
        #endif
        #if KIDO_VISUAL
        if ProcessInfo.processInfo.environment["KIDO_APP_QUIT_VERIFY"] == "1", let owner = owners.first ?? open(.local) {
            let deadline = Date().addingTimeInterval(15)
            @MainActor func ready() {
                if owner.testBanner.isHidden {
                    note("quit verification ready, offscreen=\(!NSApp.isActive && NSApp.windows.allSatisfy { !$0.isVisible && !$0.isKeyWindow && !$0.isMainWindow })")
                } else if Date() < deadline {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { ready() }
                }
            }
            ready()
        }
        #endif
        #if KIDO_STRESS
        if owners.isEmpty { routes.ordinaryOpen() }
        if let owner = owners.first {
            Stress(owner: owner).run()
        }
        #endif
    }

    private func connection(for host: Host) -> Connection {
        if let connection = connections.first(where: { $0.host == host }) { return connection }
        let connection = Connection(host: host, identities: identities, paths: paths)
        #if KIDO_VISUAL
        testConfigureConnection(connection)
        #endif
        connections.append(connection)
        Notifier.shared.register(connection)
        connection.changed = { [weak self, weak connection] in
            guard let self, let connection else { return }
            owners.filter { $0.alive && $0.connection === connection }.forEach { $0.connectionChanged() }
            if current?.connection === connection { updateMenu(current) }
            refreshSessionMenu()
            refreshSidebars()
            paletteStateChanged()
            dispatchConnectionSheet(connection)
            switch connection.state {
            case .down(_, .stopped), .mismatch, .refused, .security, .changed:
                menuRequesters.removeValue(forKey: connection.id)
            default: break
            }
        }
        connection.programFailed = { [weak self, weak connection] failure in
            guard let self, let connection else { return }
            let candidates = owners.filter { $0.alive && $0.connection === connection && $0.currentSession?.id == failure.session }
            guard let owner = candidates.first(where: { failure.window != nil && $0.shownWindow == failure.window }) ?? candidates.first else { return }
            owner.showProgramFailure(failure)
            paletteStateChanged()
        }
        connection.directoryChanged = { [weak self, weak connection] change in
            guard let self, let connection else { return }
            defer {
                paletteStateChanged()
                if current?.connection === connection { updateMenu(current) }
            }
            refreshSidebars()
            guard case .sessions(let becameGroup) = change else { return }
            if becameGroup {
                connections.removeAll { $0 === connection }
                connections.append(connection)
                routes.remember(connection.host)
                refreshSidebars()
                menuRequesters.removeValue(forKey: connection.id)
            }
            refreshSessionMenu()
        }
        return connection
    }

    private func otherWindow(connection: Connection, target: WindowOwner.InitialTarget? = nil, excluding owner: WindowOwner? = nil) -> WindowOwner? {
        let candidates = owners.filter {
            $0 !== owner && $0.alive && $0.connection === connection && (target.map($0.showsOrRequests) ?? true)
        }
        return keyOwners.lazy.compactMap { key in candidates.first { $0.ownerID == key } }.first ?? candidates.first
    }

    @discardableResult private func dispatchConnectionSheet(_ connection: Connection, requester: WindowOwner? = nil) -> Bool {
        let candidates = owners.filter { $0.alive && $0.connection === connection }
        let owner = requester ?? candidates.first(where: \.isKeyHost) ?? candidates.first ?? menuRequesters[connection.id]?.owner
        guard let owner, owner.alive, owner.preparedAlert == nil, owner.sheet == nil,
              let claim = connection.askForSheet() else { return false }
        if sessionMenuFocus?.owner === owner { closeSessionMenu() }
        owner.presentConnectionSheet(connection, claim: claim)
        menuRequesters.removeValue(forKey: connection.id)
        return true
    }

    func connectMenuHost(_ host: Host, in owner: WindowOwner) {
        if !routes.recent.entries.contains(where: { $0.host == host }) { routes.remember(host) }
        let connection = connection(for: host)
        if dispatchConnectionSheet(connection, requester: owner) { return }
        switch connection.state { case .connecting, .up: return; default: break }
        connection.markHostAttempt()
        menuRequesters[connection.id] = MenuRequester(owner)
        connection.start()
        paletteStateChanged()
    }

    private func disconnect(_ connection: Connection) {
        guard connection.host != .local else { return }
        let closing = owners.filter { $0.alive && $0.connection === connection }
        connections.removeAll { $0 === connection }
        menuRequesters.removeValue(forKey: connection.id)
        owners.forEach { $0.cancelConnectionSheet(connection) }
        closing.forEach { $0.close() }
        endConnection(connection)
        owners.forEach { $0.forgetHistory(connection.host) }
        routes.remember(connection.host)
        refreshSessionMenu()
        refreshSidebars()
        paletteStateChanged()
    }

    @discardableResult func open(_ host: Host, start: Bool = true, cause: WindowOwner.DialCause = .launch, initialTarget: WindowOwner.InitialTarget? = nil) -> WindowOwner? {
        guard let runtime else { return nil }
        let connection = connection(for: host)
        if let initialTarget, let model = connection.model,
           model.instance != initialTarget.instance.description || !model.layout.layout.openSessions.contains(where: { $0.id == initialTarget.session }) {
            return nil
        }
        if start {
            switch connection.state {
            case .down(_, .stopped), .stoppedByUser: connection.start()
            default: break
            }
        }
        if let existing = otherWindow(connection: connection, target: initialTarget) {
            existing.reveal()
            dispatchConnectionSheet(connection, requester: existing)
            return existing
        }
        let owner = WindowOwner(connection: connection, runtime: runtime, cause: cause)
        if let initialTarget { owner.selectInitially(initialTarget) }
        else if let model = connection.model, let first = model.layout.layout.openSessions.first {
            owner.selectInitially(.init(instance: ServerInstance(model.instance), session: first.id))
        }
        owners.append(owner)
        owner.sidebarContents = { [weak self] owner in
            guard let self, sidebarFilter.grouped else { return .current(owner.currentSidebarContent) }
            refreshSidebars()
            return nil
        }
        owner.sidebar.filter = sidebarFilter
        owner.sidebar.sessionMenuIsOpen = { [weak self, weak owner] in self?.sessionMenuFocus?.owner === owner }
        owner.sidebar.showSessionMenu = { [weak self, weak owner] in if let owner { self?.showSessionMenu(in: owner) } }
        owner.sidebar.sessionPresentationChanged = { [weak self, weak owner] in if self?.sessionMenuFocus?.owner === owner { self?.closeSessionMenu(.moved) } }
        owner.sidebar.sessionContextMenu = { [weak self, weak owner] in
            guard let self, let owner, let snapshot = owner.snapshot, let session = owner.navigation.session else { return nil }
            return sessionContextMenu(.init(place: owner.connection.id, instance: snapshot.serverInstance, session: session), in: owner)
        }
        owner.sidebar.list.chooseFilter = { [weak self] in self?.sidebarFilter = $0 }
        owner.sidebar.list.activateDestination = { [weak self, weak owner] destination, focus in if let owner { self?.activateSession(destination, in: owner, focus: focus) } }
        owner.sidebar.list.locationAction = { [weak self, weak owner] action in if let owner { self?.locationAction(action, in: owner) } }
        owner.sidebar.list.locationMenu = { [weak self, weak owner] content in
            guard let self, let owner else { return nil }
            return locationContextMenu(content, in: owner)
        }
        owner.sidebar.list.sessionAction = { [weak self, weak owner] target, action in if let owner { self?.sessionAction(target, action, in: owner) } }
        owner.sidebar.list.sessionMenu = { [weak self, weak owner] target in
            guard let self, let owner else { return nil }
            return sessionContextMenu(target, in: owner)
        }
        owner.sidebar.list.shown = { [weak owner] in owner?.shownRecords($0) ?? [:] }
        owner.sidebar.list.closeRecord = { [weak self, weak owner] target, pane, record in if let owner { self?.closeSidebarRecord(target, pane: pane, record: record, in: owner) } }
        owner.sidebar.list.closePane = { [weak self, weak owner] target, row, force in if let owner { self?.closeSidebarPane(target, row, in: owner, force: force) } }
        owner.sidebar.list.move = { [weak self, weak owner] target, move in if let owner { self?.reorderSession(target, move, in: owner) } }
        owner.isOnlyWindow = { [weak self] in
            self?.owners.filter(\.alive).count == 1
        }
        owner.requestConnectionSheet = { [weak self, weak owner] connection in
            guard let self, let owner else { return false }
            return dispatchConnectionSheet(connection, requester: owner)
        }
        owner.reconcileFloats = { [weak self] in
            guard let self else { return }
            WindowOwner.reconcileFloats(owners)
        }
        owner.becameKey = { [weak self, weak owner] in
            guard let self, let owner else { return }
            keyOwners.removeAll { $0 == owner.ownerID }
            keyOwners.insert(owner.ownerID, at: 0)
            voice.changed()
        }
        owner.pageMoved = { [weak self] in self?.voice.changed() }
        owner.paletteDestination = { [weak self, weak owner] position in
            guard let self, let owner else { return nil }
            guard let instance = owner.snapshot?.serverInstance else { return nil }
            return otherWindow(connection: owner.connection, target: .init(instance: instance, session: position.session), excluding: owner) ?? owner
        }
        owner.initialDestination = { [weak self, weak owner] target in
            guard let self, let owner else { return nil }
            return otherWindow(connection: owner.connection, target: target, excluding: owner)
        }
        if owner.isKeyHost { owner.becameKey() }
        owner.snapshotReceived = { [weak self, weak owner] in
            guard let self else { return }
            defer { paletteStateChanged(); refreshSessionMenu(); refreshSidebars() }
            guard let owner, let snapshot = owner.snapshot else { return }
            let host = owner.host
            guard let pending = pendingJumps[host] else { return }
            if pending.deadline <= Date() || snapshot.serverInstance != pending.target.instance {
                pendingJumps.removeValue(forKey: host)
            } else if owner.projection.placements[pending.target.position.pane] != nil {
                pendingJumps.removeValue(forKey: host)
                route(pending.target)
            }
        }
        owner.onClose = { [weak self, weak owner] in
            if self?.paletteFocus?.owner === owner { self?.closePalette(.moved) }
            if self?.sessionMenuFocus?.owner === owner { self?.closeSessionMenu(.moved) }
            self?.updateMenu(self?.current)
            self?.paletteStateChanged()
            self?.owners.removeAll { $0 === owner }
            self?.keyOwners.removeAll { $0 == owner?.ownerID }
            self?.refreshSessionMenu()
            self?.refreshSidebars()
        }
        owner.menuChanged = { [weak self, weak owner] in
            guard let self else { return }
            if current === owner { updateMenu(current) }
        }
        updateMenu(current)
        if start { owner.begin(cause); dispatchConnectionSheet(connection) }
        return owner
    }

    @MainActor private struct SessionPresentation {
        @MainActor struct Place {
            let connection: Connection
            let snapshot: Snapshot?
            let projection: PaneProjection
            let place: SessionMenuRow.Place
            var group: SessionMenuRow.Group {
                .init(id: connection.id, place: place, directory: connection.model.map { .init(instance: ServerInstance($0.instance), sessions: snapshot?.sessions ?? sessionNodes(model: $0)) }, state: connection.sessionPresentation)
            }
        }
        enum Scope { case all, locations(Set<UUID>) }
        let places: [Place]
        let recent: [RecentLocation]
        let targets: [String: SessionMenuRow.Target]
        func elsewhere(_ owner: WindowOwner) -> Set<SessionMenuRow.Target> { Set(targets.filter { $0.key != owner.ownerID }.map(\.value)) }
    }
    func sessionEntries(owner: WindowOwner?) -> [PaletteEntry] {
        let targets = Dictionary(uniqueKeysWithValues: owners.filter(\.alive).compactMap { owner -> (String, SessionMenuRow.Target)? in
            guard let snapshot = owner.snapshot, let session = owner.navigation.session else { return nil }
            return (owner.ownerID, .init(place: owner.connection.id, instance: snapshot.serverInstance, session: session))
        })
        let selected = owner.flatMap { targets[$0.ownerID] }
        let shown = Set(targets.values)
        let places = connections.filter { $0.host == .local } + connections.filter { $0.host != .local && !$0.isHostAttempt }
        return places.flatMap { connection -> [PaletteEntry] in
            guard connection.sessionPresentation == .ready, let model = connection.model else { return [] }
            let instance = ServerInstance(model.instance)
            return model.layout.layout.sessions.map { session in
                let target = SessionMenuRow.Target(place: connection.id, instance: instance, session: session.id)
                let suffix = selected == target ? " · this window" : shown.contains(target) ? " · in another window" : ""
                let closed: Bool = if case .closed = session { true } else { false }
                return PaletteEntry(id: .session(target), title: closed ? "Session · " + connection.host.label + " › " + session.name : session.name, detail: closed ? "stopped" : "Session · " + connection.host.label + suffix, icon: .symbol("rectangle.stack"), check: { [weak connection] in connection?.validates(target) == true ? nil : "That session is gone" }, operation: .session(target, state: closed ? .closed : .open))
            }
        }
    }

    private func sessionPresentation(_ scope: SessionPresentation.Scope = .all) -> SessionPresentation {
        let connections = switch scope {
        case .all: self.connections
        case .locations(let ids): self.connections.filter { ids.contains($0.id) }
        }
        let places = (connections.filter { $0.host == .local } + connections.filter { $0.host != .local && !$0.isHostAttempt }).map { connection -> SessionPresentation.Place in
            let snapshot = connection.model.flatMap { Snapshot(model: $0) }
            return .init(connection: connection, snapshot: snapshot, projection: PaneProjection(snapshot),
                         place: connection.host == .local ? .local : .remote(connection.host.label))
        }
        let targets = Dictionary(uniqueKeysWithValues: owners.filter(\.alive).compactMap { owner -> (String, SessionMenuRow.Target)? in
            guard let snapshot = owner.snapshot, let session = owner.navigation.session else { return nil }
            return (owner.ownerID, .init(place: owner.connection.id, instance: snapshot.serverInstance, session: session))
        })
        guard case .all = scope else { return .init(places: places, recent: [], targets: targets) }
        let recentHosts = routes.recent.entries.map(\.host)
        let recent = recentHosts.compactMap { host -> RecentLocation? in
            let connection = connections.first { $0.host == host }
            guard connection == nil || connection?.isHostAttempt == true else { return nil }
            let state: SessionMenuRow.HostState
            if let connection {
                switch connection.state {
                case .connecting, .up: state = .connecting
                default: state = .failed(connection.menuFailureReason ?? "Could not connect.")
                }
            } else { state = .idle }
            return .init(host: host, name: host.label, state: state)
        }
        return .init(places: places, recent: recent, targets: targets)
    }
    private var sidebarRefreshQueued = false
    private func refreshSidebars() {
        guard sidebarFilter.grouped, !sidebarRefreshQueued, owners.contains(where: \.alive) else { return }
        sidebarRefreshQueued = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            sidebarRefreshQueued = false
            guard sidebarFilter.grouped else { return }
            let owners = owners.filter(\.alive)
            guard !owners.isEmpty else { return }
            let presentation = sidebarFilter == .location ? sessionPresentation(.locations(Set(owners.map { $0.connection.id }))) : sessionPresentation()
            for owner in owners { owner.sidebar.list.show(sidebarContent(for: owner, presentation: presentation)) }
        }
    }

    private func sidebarContent(for owner: WindowOwner, presentation: SessionPresentation) -> SidebarContent {
        let current = owner.currentSidebarContent
        let places: [SessionPresentation.Place]
        let recent: [RecentLocation]
        switch sidebarFilter {
        case .session: return .current(current)
        case .location: (places, recent) = (presentation.places.filter { $0.connection.id == owner.connection.id }, [])
        case .all: (places, recent) = (presentation.places, presentation.recent)
        }
        let elsewhere = presentation.elsewhere(owner)
        let sections = places.map { place -> SidebarSection in
            let connection = place.connection
            let header = LocationHeader(host: connection.host, connection: connection.id, name: connection.host.label, state: connection.model == nil && connection.sessionPresentation == .ready ? .recovering : connection.sessionPresentation)
            guard let directory = place.snapshot else { return connection.host == .local ? .local(connection.id, header.state, []) : .location(header, []) }
            let instance = directory.serverInstance
            let attached = current.snapshot.flatMap { owner.connection === connection && $0.serverInstance == instance ? $0 : nil }
            var attachedNodes: [SessionID: [SidebarFeed.Node]] = [:]
            for case .open(let id, _, let nodes, _) in attached?.sessions ?? [] { attachedNodes[id] = nodes }
            if connection.sessionPresentation == .ready {
                owner.sidebar.list.pruneSessions(place: connection.id, instance: instance, sessions: Set(directory.sessions.map(\.id)))
            }
            let sessions = directory.sessions.map { session in
                let target = SessionMenuRow.Target(place: connection.id, instance: instance, session: session.id)
                if case .closed = session {
                    let starting = owners.contains { $0.alive && $0.connection === connection && $0.openingSessions.contains(session.id) }
                    return SessionSection(target: target, name: session.name, place: place.place, content: starting ? .opening : .closed)
                }
                let selected = target == current.target
                let (snapshot, nodes, projection) = if let attached, let nodes = attachedNodes[session.id],
                                                      selected || owner.welcomed || header.state != .ready {
                    (attached, nodes, current.projection)
                } else {
                    (directory, session.nodes, place.projection)
                }
                let scope = (selected ? current.scope : nil) ?? SidebarScope(session: session.id, presentation: .unselected, windows: nodes.map(\.window))
                return SessionSection(target: target, name: session.name,
                                      place: place.place,
                                      presence: selected ? .selected : elsewhere.contains(target) ? .elsewhere : .unshown,
                                      snapshot: snapshot, scope: scope, projection: projection)
            }
            return connection.host == .local ? .local(connection.id, header.state, sessions) : .location(header, sessions)
        }
        return .sections(sections + recent.map(SidebarSection.recent))
    }

    private func closeSidebarPane(_ target: SessionMenuRow.Target, _ row: SidebarRow, in owner: WindowOwner, force: Bool) {
        guard let pane = row.target?.pane else { return }
        if owner.connection.id == target.place, owner.snapshot?.serverInstance == target.instance, owner.projection.items[pane] != nil {
            return owner.confirmClose(.pane(pane), name: row.title, force: force)
        }
        if let connection = connections.first(where: { $0.validates(target) }) {
            if connection.model?.pane(pane)?.rootCloseable == true || connection.closeIntents[.init(instance: target.instance, pane: pane)] != nil {
                return owner.closeProgram(pane, name: row.title, connection: connection, projection: connection.closeProjection, destination: target, force: force)
            }
        }
        closeSidebarTarget(target, object: .pane(pane), name: row.title, in: owner)
    }

    private func closeSidebarRecord(_ target: SessionMenuRow.Target, pane: PaneID, record: String, in owner: WindowOwner) {
        connections.first { $0.validates(target) }?.closeRecord(target, pane: pane, record: record) { [weak owner] error in
            if let error { owner?.notice("Could not close the record", error) }
        }
    }

    private func reorderSession(_ target: SessionMenuRow.Target, _ move: ReorderMove, in owner: WindowOwner) {
        guard let connection = connections.first(where: { $0.validates(target) }), let model = connection.model else { return }
        if owner.connection === connection, owner.snapshot?.serverInstance == target.instance, owner.navigation.session == target.session { owner.submit(move); return }
        guard let snapshot = Snapshot(model: model), let edit = snapshot.reorderEdit(move) else { return }
        connection.editSession(target, edit) { [weak owner] result in if case .failure(let error) = result { owner?.notice("Could not reorder the windows", failureText(error)) } }
    }

    func sessionAction(_ target: SessionMenuRow.Target, _ action: SessionAction, in owner: WindowOwner) {
        guard owner.alive, let connection = connections.first(where: { $0.id == target.place }),
              connection.model?.instance == target.instance.description,
              let session = connection.model?.layout.layout.sessionEntry(target.session) else { return }
        switch (session, action) {
        case (_, .open): activateSession(.init(target: target, selection: .session), in: owner)
        case (_, .close): closeSidebarTarget(target, object: .session(target.session), name: session.name, in: owner)
        case (.open, .reconnect):
            guard connection.host == .local else { return }
            locationAction(.reconnect(connection.id), in: owner)
        case (_, .openWindow): activateSession(.init(target: target, selection: .session), in: owner, openWindow: true)
        case (.open, .rename): renameSession(target, in: owner)
        case (.open, .newWindow), (.open, .newAgent):
            guard connection.validates(target) else { return }
            routeSession(.init(instance: target.instance, session: target.session, newWindow: action == .newAgent ? .agent : .shell), connection: connection, in: owner)
        case (.closed, .reconnect), (.closed, .rename), (.closed, .newWindow), (.closed, .newAgent): break
        }
    }

    func locationAction(_ action: LocationAction, in owner: WindowOwner) {
        guard owner.alive else { return }
        switch action {
        case .connect(let host):
            guard routes.recent.entries.contains(where: { $0.host == host }), !connections.contains(where: { $0.host == host && !$0.isHostAttempt }) else { return }
            connectMenuHost(host, in: owner)
        case .removeRecent(let host):
            guard routes.recent.entries.contains(where: { $0.host == host }), !connections.contains(where: { $0.host == host && !$0.isHostAttempt }) else { return }
            routes.removeRecent(host)
        case .reconnect(let id):
            guard let connection = connections.first(where: { $0.id == id }), connection.sessionPresentation != .ready else { return }
            if !dispatchConnectionSheet(connection, requester: owner) { connection.reconnect() }
        case .create(let id):
            guard let connection = connections.first(where: { $0.id == id }), !connection.isHostAttempt, connection.sessionPresentation == .ready else { return }
            closeSessionMenu()
            if owner.connection === connection { owner.newSession() }
            else { owner.switchConnection(connection, intent: .create) }
        case .disconnect(let id):
            guard let connection = connections.first(where: { $0.id == id }), !connection.isHostAttempt else { return }
            disconnect(connection)
        }
    }

    private struct LocationContext {
        let owner: WindowOwner
        let action: LocationAction
    }
    func locationContextMenu(_ content: LocationCell.Content, in owner: WindowOwner) -> NSMenu {
        closeSessionMenu(.moved)
        let menu = NSMenu()
        menu.autoenablesItems = false
        let items: [(String, LocationAction, Bool)]
        switch content {
        case .connected(let header):
            items = [(header.state == .ready ? "New Session" : "Reconnect", header.state == .ready ? .create(header.connection) : .reconnect(header.connection), true), ("Disconnect", .disconnect(header.connection), true)]
        case .recent(let recent):
            let title: String = if case .failed = recent.state { "Reconnect" } else { "Connect" }
            items = [(title, .connect(recent.host), recent.state != .connecting), ("Remove from Recent Hosts", .removeRecent(recent.host), true)]
        }
        for (index, item) in items.enumerated() {
            if index > 0 { menu.addItem(.separator()) }
            let row = menu.addItem(withTitle: item.0, action: #selector(locationContextAction(_:)), keyEquivalent: "")
            row.target = self
            row.isEnabled = item.2
            row.representedObject = LocationContext(owner: owner, action: item.1)
        }
        return menu
    }
    @objc private func locationContextAction(_ sender: NSMenuItem) {
        guard let context = sender.representedObject as? LocationContext else { return }
        locationAction(context.action, in: context.owner)
    }

    private struct SessionContext {
        let owner: WindowOwner
        let target: SessionMenuRow.Target
        let command: SessionAction
    }

    func sessionContextMenu(_ target: SessionMenuRow.Target, in owner: WindowOwner) -> NSMenu {
        closeSessionMenu(.moved)
        let menu = NSMenu()
        menu.autoenablesItems = false
        let ready = connections.first { $0.id == target.place && $0.model?.instance == target.instance.description }?.sessionPresentation == .ready
        let commands: [(String, SessionAction)]
        if case .closed = connections.first(where: { $0.id == target.place })?.model?.layout.layout.sessionEntry(target.session) {
            commands = [("Start", .open), ("Delete Session…", .close)]
        } else { commands = [("Rename Session…", .rename), ("Close Session", .close)] }
        for (title, command) in commands {
            let item = menu.addItem(withTitle: title, action: #selector(sessionContextAction(_:)), keyEquivalent: "")
            item.target = self
            item.isEnabled = ready
            item.representedObject = SessionContext(owner: owner, target: target, command: command)
            if case .open = command { menu.addItem(.separator()) }
        }
        return menu
    }

    @objc private func sessionContextAction(_ sender: NSMenuItem) {
        guard let context = sender.representedObject as? SessionContext,
              context.owner.alive,
              let connection = connections.first(where: { $0.id == context.target.place }),
              connection.sessionPresentation == .ready,
              connection.model?.instance == context.target.instance.description,
              connection.model?.layout.layout.sessionEntry(context.target.session) != nil else { return }
        sessionAction(context.target, context.command, in: context.owner)
    }

    func sessionMenuIsOpen(in sidebar: Sidebar) -> Bool { sessionMenuFocus?.owner.sidebar === sidebar }

    func showSessionMenu(in owner: WindowOwner) {
        guard owner.alive else { return }
        if sessionMenuFocus?.owner === owner { return closeSessionMenu() }
        closePalette()
        closeSessionMenu(.moved)
        sessionMenuFocus = (owner, owner.inputResponder)
        let panel = SessionMenuPanel()
        sessionMenuPanel = panel
        panel.dismiss = { [weak self] in self?.closeSessionMenu() }
        panel.activate = { [weak self, weak owner] action in
            guard let self, let owner, owner.alive else { return }
            switch action {
            case .host(let key):
                guard let host = routes.recent.entries.map(\.host).first(where: { $0.clipboardKey == key }) else { return }
                locationAction(.connect(host), in: owner)
                return
            case .connectRemote:
                closeSessionMenu()
                connectRemoteHost()
                return
            case .reconnect(let id):
                locationAction(.reconnect(id), in: owner)
                return
            case .disconnect(let id):
                locationAction(.disconnect(id), in: owner)
                return
            case .session(let target, let newWindow):
                closeSessionMenu()
                activateSession(.init(target: target, selection: .session), in: owner, openWindow: newWindow)
            case .create(let id):
                closeSessionMenu()
                locationAction(.create(id), in: owner)
            case .command(.rename): closeSessionMenu(); renameSession(in: owner)
            case .command(.close): closeSessionMenu(); closeSession(in: owner)
            }
        }
        refreshSessionMenu()
        panel.revealSelection()
        panel.moved = sessionMenuLifecycle.begin(panel: panel, anchor: owner.sidebar.sessionTitle) { [weak self] in self?.closeSessionMenu(.moved) }
        if !background { panel.makeKeyAndOrderFront(nil) }
    }

    private func refreshSessionMenu() {
        guard let panel = sessionMenuPanel, let owner = sessionMenuFocus?.owner else { return }
        let presentation = sessionPresentation()
        let elsewhere = presentation.elsewhere(owner)
        let groups = presentation.places.map(\.group)
        panel.appearance = owner.window.effectiveAppearance
        let recent = presentation.recent.map { SessionMenuRow.RecentHost(key: $0.host.clipboardKey, name: $0.name, state: $0.state) }
        let resized = panel.update(sessionMenuRows(groups: groups, selected: presentation.targets[owner.ownerID], elsewhere: elsewhere, recent: recent))
        if let anchor = SessionMenuPanel.Anchor(title: owner.sidebar.sessionTitle, contentHeight: owner.window.contentLayoutRect.height), resized || anchor != sessionMenuAnchor {
            sessionMenuAnchor = anchor
            panel.place(anchor)
        }
    }

    func closeSessionMenu(_ reason: CloseReason = .dismiss) {
        guard let panel = sessionMenuPanel else { return }
        sessionMenuPanel = nil
        sessionMenuAnchor = nil
        sessionMenuLifecycle.end()
        let focus = sessionMenuFocus
        sessionMenuFocus = nil
        panel.close()
        if reason == .dismiss { restorePanelFocus(focus) }
    }

    #if KIDO_VISUAL
    func visualActivateSession(_ id: SessionID, instance: ServerInstance, in owner: WindowOwner, newWindow: Bool) {
        activateSession(.init(target: .init(place: owner.connection.id, instance: instance, session: id), selection: .session), in: owner, openWindow: newWindow)
    }
    #endif

    func activateSession(_ destination: SessionDestination, in owner: WindowOwner, focus: SelectionFocus = .pane, openWindow: Bool = false) {
        let target = destination.target
        guard owner.alive, let connection = connections.first(where: { $0.id == target.place }),
              connection.model?.instance == target.instance.description,
              connection.model?.layout.layout.sessionEntry(target.session) != nil else {
            return owner.notice("The session is no longer available", "This window has not changed.")
        }
        if case .pane(let position, _) = destination.selection,
           connection.model?.layout.layout.locate(position.pane)?.session.id != target.session {
            return owner.notice("The pane is no longer available", "This window has not changed.")
        }
        routeSession(.init(instance: target.instance, session: target.session, selection: destination.selection, focus: focus), connection: connection, in: owner, openWindow: openWindow)
    }

    private func routeSession(_ target: WindowOwner.InitialTarget, connection: Connection, in owner: WindowOwner, openWindow: Bool = false) {
        var presenter = owner
        defer {
            if !background || presenter.window.isVisible {
                presenter.window.deminiaturize(nil)
                presenter.window.makeKeyAndOrderFront(nil)
            }
            dispatchConnectionSheet(connection, requester: presenter)
            refreshSidebars()
        }
        if let other = otherWindow(connection: connection, target: target, excluding: owner) {
            presenter = other
            other.selectInitially(target)
        } else if openWindow, owner.connection !== connection || owner.navigation.session != target.session {
            if let opened = open(connection.host, cause: .newWindow, initialTarget: target) { presenter = opened }
        } else if owner.connection === connection {
            owner.selectInitially(target)
        } else { owner.switchConnection(connection, intent: .session(target)) }
    }

    private func endConnection(_ connection: Connection) {
        closingConnections.enter()
        connection.close()
        connection.ended.notify(queue: .global()) { @Sendable [closingConnections] in closingConnections.leave() }
    }

    func route(_ target: NoticeTarget, now: Date = Date()) {
        let host: Host
        if target.host == "local" { host = .local }
        else if target.host.hasPrefix("ssh:") { host = .remote(String(target.host.dropFirst(4))) }
        else if target.host.hasPrefix("tls:"), let name = try? ServerName(String(target.host.dropFirst(4))) { host = .tls(name) }
        else { return }
        let candidates = owners.filter { $0.alive && $0.host == host }
        let containing = candidates.filter {
            $0.snapshot?.serverInstance == target.instance && $0.projection.placements[target.position.pane] != nil
        }
        let inSession = containing.filter { $0.snapshot?.client.session == target.position.session }
        let owner = inSession.first { $0.isKeyHost } ?? inSession.first
            ?? containing.first { $0.isKeyHost } ?? containing.first
            ?? candidates.first { $0.isKeyHost } ?? candidates.first
        if let owner {
            owner.reveal()
            owner.perform(.jump(target.position))
        } else {
            pendingJumps[host] = (target, now.addingTimeInterval(30))
            routes.connect(host, cause: host == .local ? .newWindow : .remoteRequest)
        }
    }

    func applicationShouldOpenUntitledFile(_ sender: NSApplication) -> Bool { true }
    func applicationOpenUntitledFile(_ sender: NSApplication) -> Bool {
        if !owners.contains(where: \.alive) { routes.ordinaryOpen() }
        return true
    }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        guard let owner = reopenOwner else {
            routes.ordinaryOpen(cause: .reopen)
            return false
        }
        if owners.contains(where: { $0.alive && $0.window.isVisible && !$0.window.isMiniaturized }) { return true }
        if !background {
            owner.window.deminiaturize(nil)
            owner.window.makeKeyAndOrderFront(nil)
        }
        return false
    }

    func updateMenu(_ owner: WindowOwner?, responder: NSResponder? = nil) {
        menus.update(owner?.navigation ?? SessionModel(), sessions: owner?.connection.model?.layout.layout.sessions ?? [])
        let view = NSApp.mainMenu?.items.first { $0.title == "View" }?.submenu
        for item in view?.items.prefix(2) ?? [].prefix(2) { item.target = owner?.sidebar }
        view?.items.first?.title = owner?.sidebar.isCollapsed == true ? "Show Sidebar" : "Hide Sidebar"
        let pane = PaneView.owner(responder ?? owner?.inputResponder)
        let closeable = pane.flatMap { owner?.connection.model?.pane($0.pane)?.rootCloseable } == true
        for item in NSApp.mainMenu?.items.first(where: { $0.title == "Shell" })?.submenu?.items ?? [] {
            if case .forceClose? = item.representedObject as? PaneCommand { item.isHidden = !closeable }
        }
        if let editMenu { updatePromptMenu(editMenu, responder: responder ?? owner?.window.firstResponder) }
    }

    func applicationDidResignActive(_ notification: Notification) {
        ImagePreview.shared.close()
        Notifier.shared.attendanceChanged()
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        Notifier.shared.attendanceChanged()
        do throws(Failure) { try tools.validate() } catch { owners.forEach { $0.bundleChanged(error) } }
    }

    private static let localConnectTitle = "Connect to Local Host"
    private static let remoteConnectTitle = "Connect to Remote Host…"

    func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
        let menu = NSMenu()
        for (title, action) in [(Self.localConnectTitle, #selector(connectLocalHost)), (Self.remoteConnectTitle, #selector(connectRemoteHost))] {
            let item = menu.addItem(withTitle: title, action: action, keyEquivalent: "")
            item.target = self
        }
        if let local = connections.first(where: { $0.host == .local }), local.canStop {
            menu.addItem(.separator())
            menu.addItem(withTitle: "Stop Local Server", action: #selector(stopLocalServerFromDock), keyEquivalent: "").target = self
        }
        return menu
    }

    @objc private func stopLocalServerFromDock() {
        guard let local = connections.first(where: { $0.host == .local }) else { return }
        confirmStopServer(local, owner: nil)
    }

    func confirmStopServer(_ connection: Connection, owner: WindowOwner?) {
        guard connection.canStop else { return }
        let generation = connection.generation
        let alert = NSAlert()
        alert.messageText = connection.host == .local ? "Stop the local ko server?" : "Stop the ko server on \(connection.host.label)?"
        alert.informativeText = WindowOwner.restartWarning
        alert.addButton(withTitle: "Cancel").keyEquivalent = "\r"
        alert.buttons[0].keyEquivalentModifierMask = []
        let stop = alert.addButton(withTitle: "Stop Server")
        stop.hasDestructiveAction = true
        stop.keyEquivalent = ""
        let respond: (NSApplication.ModalResponse) -> Void = { [weak self, weak connection, weak owner] response in
            guard response == .alertSecondButtonReturn, let connection, connection.generation == generation, connection.canStop else { return }
            connection.stopServer { [weak self, weak owner] failure in
                guard let self, let failure else { return }
                let presenter = owner.flatMap { $0.alive && $0.connection === connection ? $0 : nil }
                    ?? owners.first { $0.alive && $0.connection === connection }
                if let presenter { presenter.notice("Could not stop the ko server", failure.message) }
                else {
                    let alert = NSAlert()
                    alert.messageText = "Could not stop the ko server"
                    alert.informativeText = failure.message
                    alert.addButton(withTitle: "OK")
                    _ = runAlert(alert)
                }
            }
        }
        if let owner { owner.prepareAlert(alert, respond: respond) }
        else { respond(runAlert(alert)) }
    }

    func runAlert(_ alert: NSAlert) -> NSApplication.ModalResponse {
        #if KIDO_VISUAL
        if let testAlert { return testAlert(alert) }
        #endif
        NSApp.activate(ignoringOtherApps: true)
        return alert.runModal()
    }

    func mainMenu() -> NSMenu {
        menus.rename = { [weak self] in self?.renameSession() }
        menus.close = { [weak self] in self?.closeSession() }
        menus.send = { [weak self] navigation in
            guard let self, let owner = paletteFocus?.owner ?? current else { return }
            if case .selectSession(let session) = navigation, let instance = owner.snapshot?.serverInstance {
                activateSession(.init(target: .init(place: owner.connection.id, instance: instance, session: session), selection: .session), in: owner)
            } else { owner.perform(navigation) }
        }
        menus.canSend = { [weak self] in (self?.paletteFocus?.owner ?? self?.current)?.canNavigate == true }
        menus.update(current?.navigation ?? SessionModel(), sessions: current?.connection.model?.layout.layout.sessions ?? [])
        let app = NSMenu(title: "Kido")
        app.items = [
            NSMenuItem(title: "Hide Kido", action: #selector(NSApplication.hide(_:)), keyEquivalent: ""),
            .separator(),
            NSMenuItem(title: "Quit Kido", action: #selector(quitItem), keyEquivalent: "q"),
        ]
        let view = NSMenu(title: "View")
        func item(_ title: String, _ action: Selector, _ key: String, _ mods: NSEvent.ModifierFlags) -> NSMenuItem {
            let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
            item.keyEquivalentModifierMask = mods
            return item
        }
        view.items = [
            item("Hide Sidebar", #selector(Sidebar.toggleSidebar(_:)), "S", [.command, .shift]),
            item("Focus Sidebar", #selector(Sidebar.focusSidebar(_:)), "s", .command),
            .separator(),
        ] + sidebarFilter.menuItems(target: self, action: #selector(chooseSidebarFilter(_:))) + [
            .separator(),
            item("Command Palette…", #selector(togglePalette), "p", .command),
            item("Theme…", #selector(showThemes), "", []),
        ]
        for item in view.items.prefix(2) { item.target = current?.sidebar }
        let alternate = item("Command Palette…", #selector(togglePalette), "P", [.command, .shift])
        alternate.isAlternate = true
        alternate.isHidden = true
        alternate.allowsKeyEquivalentWhenHidden = true
        view.addItem(alternate)
        for item in view.items where item.action == #selector(togglePalette) || item.action == #selector(showThemes) { item.target = self }
        let file = NSMenu(title: "File")
        let newWindow = item("New Window", #selector(PaneView.runCommand(_:)), "t", .command)
        newWindow.representedObject = PaneCommand.newWindow(.shell)
        let newAgent = item("New Agent", #selector(PaneView.runCommand(_:)), "", [])
        newAgent.representedObject = PaneCommand.newWindow(.agent)
        file.items = [item("New Session", #selector(newSession), "n", .command), newWindow, newAgent,
                      item("Close Window", #selector(closeWindow), "", []), .separator(),
                      item(Self.localConnectTitle, #selector(connectLocalHost), "", []),
                      item(Self.remoteConnectTitle, #selector(connectRemoteHost), "K", [.command, .shift]),
                      item("Pair Server…", #selector(pairServer), "", [])]
        for entry in file.items where entry.action != #selector(PaneView.runCommand(_:)) { entry.target = self }
        let runtimes = NSMenu(title: "Runtimes")
        runtimes.autoenablesItems = false
        runtimes.delegate = self
        runtimesMenu = runtimes
        file.addItem(withTitle: "Runtimes", action: nil, keyEquivalent: "").submenu = runtimes
        let find = NSMenu(title: "Find")
        find.items = [
            item("Find…", #selector(PaneView.showFind(_:)), "f", .command),
            item("Find Next", #selector(PaneView.findNext(_:)), "g", .command),
            item("Find Previous", #selector(PaneView.findPrevious(_:)), "g", [.command, .shift]),
        ]
        let edit = NSMenu(title: "Edit")
        edit.delegate = self
        editMenu = edit
        edit.items = [
            item("Undo", Selector(("undo:")), "z", .command),
            item("Redo", Selector(("redo:")), "Z", [.command, .shift]),
            .separator(),
            item("Cut", #selector(NSText.cut(_:)), "x", .command),
            item("Copy", #selector(NSText.copy(_:)), "c", .command),
            item("Paste", #selector(NSText.paste(_:)), "v", .command),
            item("Paste and Match Style", #selector(NSTextView.pasteAsPlainText(_:)), "V", [.command, .option, .shift]),
            item("Delete", #selector(NSText.delete(_:)), "", []),
            item("Select All", #selector(NSText.selectAll(_:)), "a", .command),
            .separator(),
        ]
        edit.addItem(withTitle: "Find", action: nil, keyEquivalent: "").submenu = find
        edit.addItem(item("Reload Page", #selector(PaneView.reloadPage(_:)), "r", .command))
        edit.addItem(item("Resume Page", #selector(PaneView.resumePage(_:)), "", []))
        edit.addItem(item("Prompt with Selection…", #selector(PaneView.promptSelectionItem(_:)), "o", .command))
        edit.addItem(item("Copy Mode", #selector(PaneView.toggleCopyMode(_:)), "c", [.command, .shift]))
        edit.addItem(item("Reset Clipboard and Upload Permissions", #selector(resetClipboardPermissions), "", []))
        let bar = NSMenu()
        for menu in [app, file, edit, view, voice.menu, menus.window, menus.session] {
            bar.addItem(withTitle: menu.title, action: nil, keyEquivalent: "").submenu = menu
        }
        bar.insertItem(PaneCommand.menu, at: 2)
        return bar
    }


    func updatePromptMenu(_ menu: NSMenu, responder: NSResponder?) {
        guard menu === editMenu,
              let item = menu.items.first(where: { $0.action == #selector(PaneView.promptSelectionItem(_:)) })
        else { return }
        let pane = PaneView.owner(responder)
        item.target = pane
        item.title = pane?.promptMenuTitle ?? "Prompt…"
        item.isEnabled = pane?.validateMenuItem(item) == true
    }

    func updateRuntimesMenu(_ menu: NSMenu, owner: WindowOwner?) {
        menu.removeAllItems()
        if let owner {
            for runtime in owner.runtimes {
                let count = owner.runtimePaneCount(runtime.key)
                let title = "Shut Down “\(owner.runtimeLabel(runtime.key))” — \(runtime.state.stateWord), \(count) \(count == 1 ? "pane" : "panes")"
                let entry = NSMenuItem(title: title, action: #selector(WindowOwner.shutDownRuntimeItem(_:)), keyEquivalent: "")
                entry.target = owner
                entry.representedObject = RuntimeMark.known(runtime, routed: false)
                entry.isEnabled = owner.canShutDownRuntime(runtime.key)
                menu.addItem(entry)
            }
        }
        if menu.items.isEmpty {
            let entry = NSMenuItem(title: "No Runtimes", action: nil, keyEquivalent: "")
            entry.isEnabled = false
            menu.addItem(entry)
        }
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        if menu === runtimesMenu { updateRuntimesMenu(menu, owner: current) }
        updatePromptMenu(menu, responder: current?.inputResponder ?? NSApp.keyWindow?.firstResponder)
    }

    func menuDidClose(_ menu: NSMenu) {
        guard menu === editMenu else { return }
        menu.items.first { $0.action == #selector(PaneView.promptSelectionItem(_:)) }?.target = nil
    }

    @objc func resetClipboardPermissions() {
        WindowOwner.resetClipboardPermissions(owners)
    }

    @objc func connectLocalHost() {
        routes.connect(.local, cause: .newWindow)
    }

    @objc func connectRemoteHost() {
        if !background { NSApp.activate(ignoringOtherApps: true) }
        if palettePanel == nil { togglePalette() }
        palettePanel?.palette.enter(.connect)
    }

    static func forgetAlert(_ host: ServerName) -> NSAlert {
        let alert = NSAlert()
        let name = Host.tls(host).label
        alert.messageText = "Forget \(name)?"
        alert.informativeText = "This Mac's key and certificate for \(name) are deleted. Pair again to connect."
        alert.addButton(withTitle: "Forget")
        alert.addButton(withTitle: "Cancel").keyEquivalent = "\u{1b}"
        return alert
    }

    private func removeRecent(_ host: Host) {
        guard case .tls(let name) = host else {
            routes.removeRecent(host)
            palettePanel?.palette.reloadMode()
            return
        }
        let owner = paletteFocus?.owner ?? current
        closePalette()
        let alert = Self.forgetAlert(name)
        let complete: (NSApplication.ModalResponse) -> Void = { [weak self] response in
            guard let self, response == .alertFirstButtonReturn else { return }
            Task {
                do {
                    let identities = identities
                    try await Task.detached { try identities.forget(name) }.value
                    routes.removeRecent(host)
                } catch {
                    let failure = NSAlert()
                    failure.messageText = "Kido could not forget \(host.label)"
                    failure.informativeText = error.localizedDescription
                    if let owner, owner.alive { owner.prepareAlert(failure) { _ in } }
                    else { failure.runModal() }
                }
            }
        }
        withPaletteBusy {
            if let owner { owner.prepareAlert(alert, respond: complete) }
            else { complete(alert.runModal()) }
        }
    }

    @objc func pairServer() { openPair(nil) }

    func openPair(_ host: ServerName?) {
        if !background { NSApp.activate(ignoringOtherApps: true) }
        if palettePanel == nil { togglePalette() }
        palettePanel?.palette.enter(.pair(host))
    }

    @objc func renameSession() {
        guard let owner = paletteFocus?.owner ?? current else { return }
        renameSession(in: owner)
    }

    func renameSession(in owner: WindowOwner) {
        guard let session = owner.currentSession, let instance = owner.snapshot?.serverInstance else { return }
        renameSession(.init(place: owner.connection.id, instance: instance, session: session.id), in: owner)
    }

    private func renameSession(_ target: SessionMenuRow.Target, in owner: WindowOwner) {
        guard let connection = connections.first(where: { $0.validates(target) }),
              let session = connection.model?.layout.layout.session(target.session) else { return }
        if palettePanel != nil, paletteFocus?.owner !== owner { closePalette(.moved) }
        if palettePanel == nil { showPalette(in: owner) }
        palettePanel?.palette.enter(.sessionName(.rename(target, original: session.name)))
    }

    private func closeSidebarTarget(_ target: SessionMenuRow.Target, object: CloseTarget, name: String, in owner: WindowOwner) {
        guard owner.alive else { note("close dropped \(object): owner closed"); return }
        guard owner.preparedAlert == nil else { note("close dropped \(object): alert prepared"); return }
        guard owner.sheet == nil else { note("close dropped \(object): sheet attached"); return }
        guard let connection = connections.first(where: { $0.validates(target) }), let model = connection.model,
              model.layout.layout.sessionEntry(target.session) != nil else { note("close dropped \(object): target unavailable"); return }
        let scope: CloseScope
        if case .session = object, case .closed = model.layout.layout.sessionEntry(target.session) { scope = .savedSession }
        else { scope = closeScope(PaneProjection(Snapshot(model: model, marks: model.runtimeMarks)), target: object, delegating: false) }
        let perform = { [weak owner, weak connection] in
            guard let owner else { note("close dropped \(object): owner released"); return }
            guard owner.alive else { note("close dropped \(object): owner closed"); return }
            guard let connection, connection.validates(target) else { note("close dropped \(object): target changed"); return }
            note("close sent \(object)")
            connection.delete(object, in: target) { error in if let error { owner.notice("Could not close the item", error) } }
        }
        owner.confirmClose(object, name: name, scope: scope, of: connection, perform: perform)
    }

    @objc func showThemes() {
        if palettePanel == nil { togglePalette() }
        palettePanel?.palette.enter(.theme(.pick))
    }

    @objc func closeWindow() { (paletteFocus?.owner ?? current)?.closeCurrentWindow() }
    @objc func closeSession() { if let owner = paletteFocus?.owner ?? current { closeSession(in: owner) } }
    private func closeSession(in owner: WindowOwner) {
        guard let snapshot = owner.snapshot, let session = owner.currentSession else { return }
        sessionAction(.init(place: owner.connection.id, instance: snapshot.serverInstance, session: session.id), .close, in: owner)
    }

    @objc func newSession() {
        if let owner = sessionMenuFocus?.owner {
            closeSessionMenu()
            return owner.newSession()
        }
        if let current { return current.newSession() }
        if let owner = owners.first(where: { $0.alive && $0.host == .local }) {
            owner.reveal()
            return owner.newSession()
        }
        routes.ordinaryOpen(cause: .newSession)
    }

    @objc func chooseSidebarFilter(_ item: NSMenuItem) {
        if let filter = item.representedObject as? SidebarFilter { sidebarFilter = filter }
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        if item.action == #selector(chooseSidebarFilter(_:)) {
            item.state = (item.representedObject as? SidebarFilter) == sidebarFilter ? .on : .off
        }
        guard CommandScope(item).isAvailable else { return false }
        return item.action != #selector(closeWindow) || (paletteFocus?.owner ?? current) != nil
    }

    func paletteStateChanged() {
        voice.changed()
        if let pendingPrompt, !pendingPrompt.source.valid { self.pendingPrompt = nil }
        guard let panel = palettePanel, !paletteBusy else { return }
        if case .prompt(let source) = panel.palette.mode {
            guard source.current else { closePalette(.moved); return }
            panel.palette.prompt?.sourceChanged(gone: !source.paneExists)
            return
        }
        if case .runtime(let shown) = panel.palette.mode {
            if let shown, let runtime = paletteFocus?.owner.runtimes.first(where: { $0.key == shown.key }) {
                panel.palette.refreshRuntime(RuntimeMark.known(runtime, routed: false))
            }
            return
        }
        if panel.palette.mode == .sessions { panel.palette.refresh(sessionEntries(owner: paletteFocus?.owner)); return }
        guard panel.palette.mode == .root else { return }
        withPaletteBusy {
            updateMenu(paletteFocus?.owner, responder: paletteFocus?.responder)
            panel.palette.refresh(paletteEntries(owner: paletteFocus?.owner, responder: paletteFocus?.responder))
        }
    }

    private func focusPalette(_ panel: PalettePanel) {
        let editor = panel.palette.prompt?.textView ?? panel.palette.field.currentEditor()
        let selection = panel.firstResponder === editor ? (editor as? NSTextView)?.selectedRange() : nil
        panel.makeKey()
        panel.makeFirstResponder(panel.palette.prompt?.textView ?? panel.palette.field)
        if let selection { (panel.firstResponder as? NSTextView)?.setSelectedRange(selection) }
        if let field = panel.palette.prompt?.textView { field.scrollRangeToVisible(field.selectedRange()) }
    }

    @objc func togglePalette() {
        pendingPrompt = nil
        if palettePanel != nil { return closePalette() }
        showPalette()
    }

    func showRuntimePalette(_ mark: RuntimeMark) {
        if palettePanel == nil { showPalette() }
        palettePanel?.palette.enter(.runtime(mark))
    }

    private func showPalette(_ prepared: PalettePrompt? = nil, in owner: WindowOwner? = nil) {
        closeSessionMenu()
        let source = prepared?.source.owner ?? owner ?? current
        updateMenu(source, responder: source?.inputResponder)
        let entries = paletteEntries(owner: source, responder: source?.inputResponder)
        guard let runtime = source?.runtime ?? runtime else { return }
        paletteFocus = source.map { ($0, $0.inputResponder) }
        let panel = PalettePanel(palette: PaletteView(runtime: runtime, entries: entries)) { [weak self] in
            guard let self, !paletteBusy else { return }
            closePalette(.moved)
        }
        panel.focusWindow = commandInputWindow
        palettePanel = panel
        panel.toggle = { [weak self] in self?.closePalette() }
        panel.connect = { [weak self] in self?.connectRemoteHost() }
        panel.prompt = { [weak self, weak panel] in
            guard let self, let panel else { return }
            if let entry = panel.palette.selectedEntry, entry.promptable, entry.check() == nil, case .pane(let position) = entry.id,
               let owner = paletteFocus?.owner,
               let source = owner.promptSource(position, quote: nil, preselect: .init(pane: position.pane, record: "")) {
                panel.palette.enter(.prompt(source))
            } else if let pane = PaneView.owner(paletteFocus?.responder) {
                pane.openPrompt()
            }
        }
        panel.palette.removeHost = { [weak self] host in self?.removeRecent(host) }
        panel.palette.makePair = { [weak self] host in
            guard let self else { return nil }
            let session = PairingSession(store: identities, expectedHost: host, defaultDeviceName: Foundation.Host.current().localizedName ?? "Mac",
                                         claim: { [weak self] token in self?.sentPairingTokens.insert(token).inserted ?? false },
                                         release: { [weak self] token in self?.sentPairingTokens.remove(token) })
            session.committed = { [weak self] name in
                guard let self else { return }
                routes.remember(.tls(name))
                refreshSessionMenu()
            }
            let identities = identities
            session.probe = { host, identity, within in
                let endpoint = identities.endpoint(for: host, certificate: identity.certificate)
                let timeout = Double(within.components.seconds) + Double(within.components.attoseconds) / 1e18
                let result = await Task.detached { KoClient.probe(endpoint: endpoint, within: timeout) }.value
                switch result {
                case .compatible, .mismatch: return .ready
                case .unreachable(let code, let detail):
                    if code == KO_ERR_TLS { return .serverCertificate(detail) }
                    return code == KO_ERR_IDENTITY ? .identity : .noServer
                }
            }
            session.activated = { [weak self, weak session] name in
                guard let self else { return }
                if let session, palettePanel?.palette.pair?.session === session { closePalette(.choice) }
                routes.connect(.tls(name))
            }
            return session
        }
        panel.palette.makePrompt = { [weak self, weak panel] source in
            self?.resolvePrompt(source, panel: panel)
        }
        panel.palette.modeChanged = { [weak self] in self?.pendingPrompt = nil }
        panel.palette.dismiss = { [weak self] in self?.closePalette() }
        panel.palette.chooseEntry = { [weak self, weak panel] entry, openWindow in
            guard let self, let panel else { return }
            performPalette(entry, panel: panel, openWindow: openWindow)
        }
        panel.palette.rootEntries = { [weak self] in
            guard let self else { return [] }
            updateMenu(paletteFocus?.owner, responder: paletteFocus?.responder)
            return paletteEntries(owner: paletteFocus?.owner, responder: paletteFocus?.responder)
        }
        panel.palette.sessionEntries = { [weak self] in self?.sessionEntries(owner: self?.paletteFocus?.owner) ?? [] }
        panel.palette.runtimeEntries = { [weak self] mark in
            PaletteEntry.runtimeStep(mark, owner: self?.paletteFocus?.owner, responder: self?.paletteFocus?.responder)
        }
        panel.palette.moveEntries = { [weak self] step in PaletteEntry.moveStep(step, owner: self?.paletteFocus?.owner) }
        panel.palette.moveNumber = { [weak self] window in
            self?.paletteFocus?.owner.navigation.windows.firstIndex { $0.id == window }.map { $0 + 1 }
        }
        panel.palette.modeEntries = { [weak self] query, invalid in self?.connectEntries(query: query, invalid: invalid) ?? [] }
        panel.palette.sessionName = { [weak self, weak panel] text in
            guard let self, let panel, self.palettePanel === panel,
                  case .sessionName(let target) = panel.palette.mode else { return }
            let mode = panel.palette.mode
            let operation: SessionName.Operation
            let sessions: [SessionNodes]
            switch target {
            case .create(let owner, let instance):
                guard owner.alive, owner.canNavigate, let snapshot = owner.snapshot, snapshot.serverInstance == instance else { return panel.palette.reject("That window is gone") }
                operation = .create
                sessions = snapshot.sessions
            case .rename(let destination, let original):
                guard let connection = connections.first(where: { $0.validates(destination) }), let model = connection.model else { return panel.palette.reject("That session is gone") }
                operation = .rename(destination.session, original: original)
                sessions = model.layout.layout.sessions.map { session in
                    switch session {
                    case .open(let session): .open(id: session.id, name: session.name, nodes: [], floats: [])
                    case .closed(let session): .closed(id: session.id, name: session.name)
                    }
                }
            }
            switch SessionName(text, operation: operation, sessions: sessions) {
            case .revert: closePalette()
            case .reject(let message): panel.palette.reject(message)
            case .accept(let name):
                let done: (String?) -> Void = { [weak self, weak panel] error in
                    guard let self, let panel, self.palettePanel === panel, panel.palette.mode == mode else { return }
                    if let error { panel.palette.reject(error) }
                    else { self.closePalette() }
                }
                switch target {
                case .create(let owner, _): owner.createSession(name, done: done)
                case .rename(let destination, _):
                    guard let connection = connections.first(where: { $0.validates(destination) }) else { return done("That session is gone") }
                    connection.editSession(destination, .renameSession(.init(name: name, session: destination.session))) { result in
                        switch result { case .success: done(nil); case .failure(let error): done(failureText(error)) }
                    }
                }
            }
        }
        if let prepared { panel.palette.enter(.prompt(prepared.source), prompt: prepared) }
        panel.place(over: paletteFocus?.owner)
        _ = paletteLifecycle.begin(panel: panel) { [weak self] in
            guard let self, palettePanel != nil, !paletteBusy else { return }
            closePalette(.moved)
        }
        withPaletteBusy {
            if !background { panel.makeKeyAndOrderFront(nil) }
            focusPalette(panel)
        }
    }

    private func performPalette(_ entry: PaletteEntry, panel: PalettePanel, openWindow: Bool) {
        withPaletteBusy {
            restorePanelFocus()
            if let error = entry.check() {
                panel.palette.reject(error)
                focusPalette(panel)
                return
            }
            switch entry.operation {
            case .session(let target, _):
                guard let connection = connections.first(where: { $0.validates(target) }) else { return panel.palette.reject("That session is gone") }
                let owner = paletteFocus?.owner
                closePalette(.choice)
                if let owner {
                    if owner.connection === connection, owner.snapshot?.serverInstance == target.instance, owner.navigation.session == target.session { return }
                    activateSession(.init(target: target, selection: .session), in: owner, openWindow: openWindow)
                }
                else { open(connection.host, initialTarget: .init(instance: target.instance, session: target.session)) }
            case .inert: break
            case .run(let action): closePalette(.choice); action()
            case .enter(let mode): panel.palette.enter(mode); focusPalette(panel)
            case .connectTyped(let text):
                do throws(Failure) {
                    let host = try Host(text)
                    closePalette(.choice)
                    routes.connect(host)
                } catch { panel.palette.reject(error.message); focusPalette(panel) }
            case .themeChoose, .themeUse: break
            case .clearRecent:
                routes.clearRecent()
                panel.palette.reloadMode()
                focusPalette(panel)
            }
        }
    }

    func closePalette(_ reason: CloseReason = .dismiss) {
        pendingPrompt = nil
        guard let panel = palettePanel else { return }
        withPaletteBusy {
            panel.palette.prompt?.storeDraft()
            palettePanel = nil
            paletteLifecycle.end()
            let focus = paletteFocus
            paletteFocus = nil
            panel.palette.field.abortEditing()
            panel.close()
            if reason == .dismiss { restorePanelFocus(focus) }
        }
    }

    func openPrompt(owner: WindowOwner, pane: PaneView, quote: String?, preselect: KoSchema.PromptTarget? = nil) {
        guard let position = owner.projection.placements[pane.pane],
              let source = owner.promptSource(position, quote: quote, preselect: preselect) else { return }
        resolvePrompt(source, panel: palettePanel, responder: pane)
    }

    private func resolvePrompt(_ source: PromptSource, panel: PalettePanel?, responder: NSResponder? = nil) {
        guard pendingPrompt == nil else { return }
        let mode = panel?.palette.mode
        let prompt = PalettePrompt(source: source, runtime: source.owner.runtime)
        pendingPrompt = prompt
        let connection = source.owner.connection
        prompt.load = { [weak self, weak prompt] key in
            guard let self else { return nil }
            if pendingPrompt === prompt { palettePanel?.palette.prompt?.storeDraft() }
            return connection.loadDraft(key)
        }
        prompt.save = { key, draft in
            connection.saveDraft(key, draft)
        }
        prompt.dismiss = { [weak self] in self?.closePalette() }
        prompt.delivered = { [weak self] in
            self?.closePalette()
            source.owner.promptDelivered(pane: source.pane)
        }
        prompt.resolved = { [weak self, weak prompt, weak panel] in
            guard let self, let prompt, pendingPrompt === prompt else { return }
            pendingPrompt = nil
            guard source.valid, palettePanel === panel, panel?.palette.mode == mode else { return }
            if panel == nil { showPalette(prompt) }
            guard let destination = palettePanel else { return }
            if let responder { paletteFocus = (source.owner, responder) }
            prompt.active = { [weak self, weak destination] in
                guard let destination else { return false }
                return self?.palettePanel === destination && destination.palette.mode == .prompt(source)
            }
            prompt.resolved = {}
            if panel != nil { destination.palette.enter(.prompt(source), prompt: prompt) }
            focusPalette(destination)
        }
        prompt.resolve()
    }

    private func restorePanelFocus(_ saved: (owner: WindowOwner, responder: NSResponder?)? = nil) {
        guard let focus = saved ?? paletteFocus, focus.owner.alive else { return }
        if !background { focus.owner.window.makeKeyAndOrderFront(nil) }
        let pane = PaneView.owner(focus.responder)
        if let view = focus.responder as? NSView, let host = view.window, focus.owner.owns(host), !view.isHiddenOrHasHiddenAncestor,
           pane == nil || pane === focus.owner.selectedPane {
            if !background { host.makeKey() }
            Sidebar.grantFocus(in: focus.owner.window) { if !host.makeFirstResponder(view) { focus.owner.focusSelected() } }
        } else { focus.owner.focusSelected() }
    }
    @objc private func quitItem() { quit("the Quit menu item") }
    func quit(_ reason: String) { trigger = reason; NSApp.terminate(nil) }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        ImagePreview.shared.stop()
        voice.quit()
        note("quitting: \(trigger ?? "NSApp.terminate")")
        Notifier.shared.withdrawAll()
        Upload.sweepPromises()
        let stopped = closingConnections
        connections.forEach { endConnection($0) }
        connections = []
        owners.forEach { $0.close() }
        owners = []
        stopped.notify(queue: .global()) { @Sendable in
            RunLoop.main.perform(inModes: [.common]) {
                MainActor.assumeIsolated {
                    #if KIDO_VISUAL
                    if ProcessInfo.processInfo.environment["KIDO_APP_QUIT_VERIFY"] == "1" {
                        var children = [pid_t](repeating: 0, count: 64)
                        let count = proc_listchildpids(getpid(), &children, Int32(MemoryLayout<pid_t>.size * children.count))
                        note("quit drain completed, children=\(children.prefix(Int(max(0, count))).filter { $0 > 0 })")
                    }
                    #endif
                    NSApp.reply(toApplicationShouldTerminate: true)
                }
            }
        }
        return .terminateLater
    }

    #if KIDO_STRESS
    var stressState: (SessionModel, SessionModel, SessionView?, SidebarFeed.Snapshot?) { owners.first!.stressState }
    var stressGeneration: Int { owners.first!.generation }
    var stressOwner: WindowOwner { owners.first! }
    var sidebar: Sidebar { owners.first!.sidebar }
    #endif
}

