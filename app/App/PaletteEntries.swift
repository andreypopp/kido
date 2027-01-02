import AppKit
import KoModel
import SidebarFeed
import PaneGeometry

struct PaletteEntry {
    enum ID: Equatable {
        case pane(Snapshot.Position), host(Host), command(Int), connectTyped, pairHint, clearRecent, theme(String), themeUse(Int)
        case person(String), runtime(RuntimeKey), hostRuntime, runtimeOpen(Int), runtimeDown
        case moveWindow(WindowID), moveNewWindow, movePlace(Int)
        case session(SessionMenuRow.Target), switchSession, stopServer, programOutput
    }
    let id: ID
    var order = 0
    let title: String
    let detail: String
    var hostKind: String {
        guard case .host(let host) = id else { return "" }
        if case .tls = host { return title == host.label ? "https" : "https · " + host.label }
        return "ssh"
    }
    var shortcut = ""
    enum Icon {
        case status(SidebarRow.Status), symbol(String), swatch(RuntimeMark), number(Int), text(String), move(PaneMove)
    }
    var icon: Icon?
    var inert: Bool { if case .inert = operation { true } else { false } }
    var theme: ThemeRow?
    var radio: Bool { if case .themeUse = id { true } else { false } }
    // A runtime row has its swatch in the icon slot, its detail at the right, and a failed link's message in red, cut
    // at 300pt. A row of the runtime step has its detail after the title and the return key when selected.
    var isClosedSession: Bool { if case .session(_, .closed) = operation { true } else { false } }
    var detailAtRight: Bool { if isClosedSession { return true }; return switch id { case .hostRuntime, .runtime: true; default: false } }
    var inline: Bool { switch id { case .runtimeOpen, .runtimeDown, .moveWindow, .moveNewWindow, .movePlace: true; default: false } }
    var cutDetail: String? { if case .swatch(let mark) = icon { mark.failure } else { nil } }
    var failed: Bool { cutDetail != nil }
    var agent = false
    var promptable = false
    var check: @MainActor () -> String? = { nil }
    enum SessionState { case open, closed }
    enum Operation {
        case inert
        case session(SessionMenuRow.Target, state: SessionState)
        case run(@MainActor () -> Void), enter(PaletteMode), connectTyped(String), clearRecent, themeChoose, themeUse
    }
    let operation: Operation

    @MainActor static func panes(_ owner: WindowOwner) -> [PaletteEntry] {
        guard owner.canNavigate, let snapshot = owner.snapshot else { return [] }
        let instance = snapshot.serverInstance
        let connection = owner.connection
        let host = owner.host == .local ? [] : [owner.host.label]
        let resolve: @MainActor (PaneID) -> WindowOwner? = { [weak owner] pane in
            guard let owner, owner.connection === connection, owner.canNavigate, owner.snapshot?.serverInstance == instance,
                  owner.projection.placements[pane] != nil else { return nil }
            return owner
        }
        let reachable = Set(snapshot.promptPanes.filter(\.agent).map(\.pane))
        var entries: [PaletteEntry] = []
        func visit(_ items: [Item], session: SessionNodes) {
            for item in items {
                if let target = owner.projection.placements[item.id] {
                    let pane = target.pane
                    let detail = host + [session.name]
                    entries.append(PaletteEntry(id: .pane(target), title: item.rowTitle, detail: detail.joined(separator: " › "), icon: .status(item.indicator.0), agent: reachable.contains(item.id), promptable: reachable.contains(item.id), check: { resolve(pane) == nil ? "That pane is gone" : nil }, operation: .run { guard let owner = resolve(pane), let target = owner.projection.placements[pane] else { return }; let destination = owner.paletteDestination(target) ?? owner; destination.reveal(); destination.perform(.jump(target)) }))
                }
            }
        }
        for session in snapshot.sessions { visit(session.items, session: session) }
        return entries
    }

    @MainActor static func people(_ owner: WindowOwner) -> [PaletteEntry] {
        guard owner.canNavigate else { return [] }
        return (owner.koModel?.peopleSorted ?? []).compactMap { present, mark in
            let place = owner.personPlace(present)
            guard place.target != nil else { return nil }
            let login = mark.login
            return PaletteEntry(id: .person(login), title: "Go to " + mark.long, detail: place.text, operation: .run { [weak owner] in owner?.goToPerson(login) })
        }
    }

    // `Host` when the pane in focus runs in a runtime, then one row for each runtime of the server.
    @MainActor static func runtimes(_ owner: WindowOwner) -> [PaletteEntry] {
        guard owner.canNavigate else { return [] }
        let host: [PaletteEntry] = owner.focusedRuntime == nil ? [] : [
            PaletteEntry(id: .hostRuntime, title: "Host", detail: "this Mac", icon: .symbol("desktopcomputer"), operation: .enter(.runtime(nil)))
        ]
        return host + owner.runtimes.map { runtime in
            let mark = RuntimeMark.known(runtime, routed: false)
            let detail = ["\(runtime.kind.rawValue)", runtime.state.stateWord, runtime.state.failure].compactMap { $0 }.joined(separator: " · ")
            return PaletteEntry(id: .runtime(runtime.key), title: "Runtime: " + owner.runtimeLabel(runtime.key), detail: detail, icon: .swatch(mark), operation: .enter(.runtime(mark)))
        }
    }

    // The ways to open a pane in a runtime. The splits need a live pane in focus, as the split commands do.
    @MainActor static func runtimeStep(_ mark: RuntimeMark?, owner: WindowOwner?, responder: NSResponder?) -> [PaletteEntry] {
        guard let owner, owner.canNavigate else { return [] }
        let target: NewPaneRuntime = mark.map { .named($0.name) } ?? .host
        let session = "in session " + (owner.snapshot.flatMap { s in s.sessions.first { $0.id == s.client.session } }?.name ?? "")
        var rows = [("New Window", NewPaneProgram.shell), ("New Agent", .agent)].enumerated().map { index, row in
            PaletteEntry(id: .runtimeOpen(index), title: row.0, detail: session,
                         check: { [weak owner] in owner?.canNavigate == true ? nil : "Not available now" },
                         operation: .run { [weak owner] in owner?.newWindow(in: nil, target, running: row.1) })
        }
        if CommandScope.mainWindow.isAvailable(responder: responder), let pane = livePane(owner, responder) {
            for (index, (title, detail, side)) in [("Split Right", "beside the focused pane", Side.right), ("Split Down", "below the focused pane", Side.down)].enumerated() {
                rows.append(PaletteEntry(id: .runtimeOpen(index + 2), title: title, detail: detail,
                                         check: { [weak owner, weak pane] in owner?.canNavigate == true && owner?.owns(pane?.window) == true ? nil : "Not available now" },
                                         operation: .run { [weak owner, weak pane] in
                    guard let owner, let pane else { return }
                    owner.paneCommand(.split(side), pane.pane, target)
                }))
            }
        }
        if let mark, owner.canShutDownRuntime(mark.key) {
            rows.append(PaletteEntry(id: .runtimeDown, title: "Shut Down Runtime", detail: mark.name,
                                     check: { [weak owner] in owner?.canShutDownRuntime(mark.key) == true ? nil : "Not available now" },
                                     operation: .run { [weak owner] in owner?.shutDownRuntime(mark.key) }))
        }
        return rows
    }

    @MainActor static func moveStep(_ step: MoveStep, owner: WindowOwner?) -> [PaletteEntry] {
        guard let owner, owner.canNavigate, let session = owner.moveSession(step.pane),
              let targets = session.moveTargets(step.pane) else { return [] }
        func name(_ pane: PaneID) -> String { owner.projection.items[pane]?.item.rowTitle ?? pane.description }
        switch step {
        case .window(let pane):
            var rows = targets.windows.map { window in
                PaletteEntry(id: .moveWindow(window.id), title: window.panes.first.map(name) ?? window.name,
                    detail: window.effectiveZoom == nil ? window.panes.dropFirst().map(name).joined(separator: " · ") : "zoomed",
                    icon: session.windows.firstIndex { $0.id == window.id }.map { .number($0 + 1) },
                    operation: window.effectiveZoom == nil ? .enter(.move(.place(pane: pane, window: window.id))) : .inert)
            }
            if targets.newWindow {
                let edit = PaneMove.newWindow(session: session.id, source: targets.source).edit(pane)
                rows.append(PaletteEntry(id: .moveNewWindow, title: "New Window", detail: "the pane alone", icon: .text("+"),
                    operation: .run { [weak owner] in owner?.submitSelecting(edit) }))
            }
            return rows
        case .place(let pane, let id):
            guard let window = targets.windows.first(where: { $0.id == id }), window.effectiveZoom == nil else { return [] }
            let focus = window.focus
            let places: [(String, PaneMove)] = [("Right of " + name(focus), .beside(focus, .right)),
                ("Below " + name(focus), .beside(focus, .bottom)), ("Left of " + name(focus), .beside(focus, .left)),
                ("Above " + name(focus), .beside(focus, .top)), ("Right edge of the window", .windowEdge(id, .right)),
                ("Bottom edge of the window", .windowEdge(id, .bottom))]
            return places.enumerated().map { index, place in
                PaletteEntry(id: .movePlace(index), title: place.0, detail: "", icon: .move(place.1),
                    operation: .run { [weak owner] in owner?.submitSelecting(place.1.edit(pane)) })
            }
        }
    }

    private enum Scope { case always, window, pane }
    fileprivate enum CommandOrder: Int {
        case newSession, switchSession, renameSession, closeSession, stopServer
        case newWindow, newAgent, closeWindow, historyBack, historyForward
        case splitRight, splitDown, closePane, forceClosePane, zoom, float, move
        case connectLocal, connectRemote, sidebar, focusSidebar, showCurrentSession, showCurrentLocation, showAllWindows, fullscreen
        case find, copyMode, prompt, resumePage, resetClipboard, themes
        case voice, muteVoice, silenceVoice, saveVoiceKey, removeVoiceKey
    }

    @MainActor static func commands(_ menu: NSMenu, owner: WindowOwner?, responder: NSResponder?, path: [String] = []) -> [PaletteEntry] {
        var entries = menu.items.flatMap { item -> [PaletteEntry] in
            if let submenu = item.submenu { return commands(submenu, owner: owner, responder: responder, path: path + [item.title].filter { !$0.isEmpty }) }
            guard let action = item.action, let (order, scope) = commandOrder(item), !item.isHidden else { return [] }
            let available = switch scope { case .always: true; case .window: owner != nil; case .pane: livePane(owner, responder) != nil }
            guard available, enabled(item, owner: owner, responder: responder) else { return [] }
            let operation: Operation
            var title = item.title
            if action == #selector(AppDelegate.connectRemoteHost) { operation = .enter(.connect) }
            else if action == #selector(AppDelegate.pairServer) { operation = .enter(.pair(nil)) }
            else if action == #selector(AppDelegate.newSession), let owner {
                title = "New Session…"
                if let instance = owner.snapshot?.serverInstance { operation = .enter(.sessionName(.create(owner, instance))) }
                else { operation = .run {} }
            }
            else if action == #selector(AppDelegate.showThemes) { operation = .enter(.theme(.pick)) }
            else if action == #selector(SessionMenus.renameItem), let owner, let session = owner.currentSession, let instance = owner.snapshot?.serverInstance {
                operation = .enter(.sessionName(.rename(.init(place: owner.connection.id, instance: instance, session: session.id), original: session.name)))
            } else if action == #selector(PaneView.promptSelectionItem(_:)), let owner, let pane = livePane(owner, responder), pane.webviewView?.composerAction == nil,
                      let position = owner.projection.placements[pane.pane],
                      let source = owner.promptSource(position, quote: pane.selectionQuote) {
                operation = .enter(.prompt(source))
            } else { operation = .run { NSApp.sendAction(action, to: item.target, from: item) } }
            return [PaletteEntry(id: .command(order.rawValue), order: order.rawValue, title: title, detail: path.joined(separator: " › "), shortcut: shortcut(item),
                                 check: { [weak owner] in
                if action == #selector(AppDelegate.newSession), let owner, owner.snapshot == nil { return "Not available now" }
                if scope == .pane, livePane(owner, owner?.inputResponder) == nil { return "Not available now" }
                return enabled(item, owner: owner, responder: owner?.inputResponder) ? nil : "Not available now"
            }, operation: operation)]
        }.sorted { $0.order < $1.order }
        if path.isEmpty, let owner, let pane = livePane(owner, responder),
           owner.moveSession(pane.pane)?.moveTargets(pane.pane) != nil {
            entries.append(PaletteEntry(id: .command(CommandOrder.move.rawValue), order: CommandOrder.move.rawValue,
                title: "Move Pane to Window…", detail: "", operation: .enter(.move(.window(pane: pane.pane)))))
            entries.sort { $0.order < $1.order }
        }
        if path.isEmpty, let owner, let id = owner.notices.lastOutput {
            entries.append(PaletteEntry(id: .programOutput, title: "Show Last Program Output", detail: "",
                operation: .run { [weak owner] in owner?.notices.showOutput(id) }))
        }
        return entries
    }

    @MainActor private static func livePane(_ owner: WindowOwner?, _ responder: NSResponder?) -> PaneView? {
        guard let owner, owner.canNavigate, let pane = PaneView.owner(responder),
              owner.owns(pane.window), !pane.isHiddenOrHasHiddenAncestor else { return nil }
        return pane
    }

    @MainActor private static func enabled(_ item: NSMenuItem, owner: WindowOwner?, responder: NSResponder?) -> Bool {
        guard CommandScope(item).isAvailable(responder: responder) else { return false }
        guard item.menu?.autoenablesItems != false else { return item.isEnabled }
        var target: Any? = item.target
        if target == nil, let action = item.action {
            var next = responder
            while let candidate = next {
                if candidate.responds(to: action) { target = candidate; break }
                next = candidate.nextResponder
            }
            if target == nil, let pane = PaneView.owner(responder), pane.responds(to: action) { target = pane }
            if target == nil, let owner, owner.responds(to: action) { target = owner }
            if target == nil { target = NSApp.target(forAction: action, to: nil, from: item) }
        }
        if let pane = target as? PaneView { return pane.canPerformMenuItem(item) }
        if let validator = target as? NSMenuItemValidation { return validator.validateMenuItem(item) }
        if let validator = target as? NSUserInterfaceValidations { return validator.validateUserInterfaceItem(item) }
        return target != nil
    }

    private static func commandOrder(_ item: NSMenuItem) -> (CommandOrder, Scope)? {
        switch item.action {
        case #selector(AppDelegate.newSession): (.newSession, .always)
        case #selector(SessionMenus.renameItem): (.renameSession, .window)
        case #selector(SessionMenus.closeItem): (.closeSession, .window)
        case #selector(AppDelegate.closeWindow): (.closeWindow, .window)
        case #selector(WindowOwner.navigateHistoryBack(_:)): (.historyBack, .window)
        case #selector(WindowOwner.navigateHistoryForward(_:)): (.historyForward, .window)
        case #selector(PaneView.runCommand(_:)):
            switch item.representedObject as? PaneCommand {
            case .newWindow(.shell): (.newWindow, .pane)
            case .newWindow(.agent): (.newAgent, .pane)
            case .split(.right): (.splitRight, .pane)
            case .split(.down): (.splitDown, .pane)
            case .close: (.closePane, .pane)
            case .forceClose: (.forceClosePane, .pane)
            case .zoom: (.zoom, .pane)
            case .float: (.float, .pane)
            default: nil
            }
        case #selector(AppDelegate.connectLocalHost): (.connectLocal, .always)
        case #selector(AppDelegate.connectRemoteHost): (.connectRemote, .always)
        case #selector(AppDelegate.pairServer): (.connectRemote, .always)
        case #selector(Sidebar.toggleSidebar(_:)): (.sidebar, .window)
        case #selector(Sidebar.focusSidebar(_:)): (.focusSidebar, .window)
        case #selector(AppDelegate.chooseSidebarFilter(_:)):
            switch item.representedObject as? SidebarFilter {
            case .session: (.showCurrentSession, .always)
            case .location: (.showCurrentLocation, .always)
            case .all: (.showAllWindows, .always)
            case nil: nil
            }
        case NSSelectorFromString("toggleFullScreen:"): (.fullscreen, .window)
        case #selector(PaneView.showFind(_:)): (.find, .pane)
        case #selector(PaneView.toggleCopyMode(_:)): (.copyMode, .pane)
        case #selector(PaneView.promptSelectionItem(_:)): (.prompt, .pane)
        case #selector(PaneView.resumePage(_:)): (.resumePage, .pane)
        case #selector(AppDelegate.resetClipboardPermissions): (.resetClipboard, .window)
        case #selector(AppDelegate.showThemes): (.themes, .always)
        case #selector(VoiceController.toggle): (.voice, .always)
        case #selector(VoiceController.mute): (.muteVoice, .always)
        case #selector(VoiceController.silence): (.silenceVoice, .always)
        case #selector(VoiceController.saveKey): (.saveVoiceKey, .always)
        case #selector(VoiceController.removeKey): (.removeVoiceKey, .always)
        default: nil
        }
    }

    private static let keys: [String: String] = [
        String(UnicodeScalar(NSLeftArrowFunctionKey)!): "←", String(UnicodeScalar(NSUpArrowFunctionKey)!): "↑",
        String(UnicodeScalar(NSRightArrowFunctionKey)!): "→", String(UnicodeScalar(NSDownArrowFunctionKey)!): "↓", "\r": "↩", " ": "Space",
    ]

    private static func shortcut(_ item: NSMenuItem) -> String {
        let key = item.keyEquivalent
        guard !key.isEmpty else { return "" }
        var modifiers = item.keyEquivalentModifierMask
        if key != key.lowercased() { modifiers.insert(.shift) }
        let glyphs: [(NSEvent.ModifierFlags, String)] = [(.function, "fn "), (.control, "⌃"), (.option, "⌥"), (.shift, "⇧"), (.command, "⌘")]
        return glyphs.filter { modifiers.contains($0.0) }.map(\.1).joined() + (keys[key] ?? key.uppercased())
    }

    static func ranked(_ entries: [PaletteEntry], query: String) -> [(entry: PaletteEntry, offsets: [[Int]])] {
        let words = query.split(whereSeparator: { $0.isWhitespace || $0 == ">" || $0 == "›" })
        guard !words.isEmpty else { return entries.map { ($0, [[], []]) } }
        return entries.enumerated().compactMap { index, entry -> (score: Int, index: Int, entry: PaletteEntry, offsets: [[Int]])? in
            let number = if case .number(let value) = entry.icon { String(value) } else { entry.hostKind }
            return fuzzyMatch(words: words, fields: [entry.title, entry.isClosedSession ? "" : entry.detail, number]).map { ($0.score, index, entry, $0.offsets) }
        }
        .sorted { ($0.score, -$0.index) > ($1.score, -$1.index) }
        .map { ($0.entry, $0.offsets) }
    }
}

extension AppDelegate {
    func paletteEntries(owner: WindowOwner?, responder: NSResponder?) -> [PaletteEntry] {
        let hosts = routes.recent.entries.map(\.host).filter { host in
            !owners.contains { $0.alive && $0.host == host }
                && !connections.contains { $0.host == host && $0.model != nil }
        }
        var commands = NSApp.mainMenu.map { PaletteEntry.commands($0, owner: owner, responder: responder) } ?? []
        commands.append(PaletteEntry(id: .switchSession, order: PaletteEntry.CommandOrder.switchSession.rawValue, title: "Switch to Session…", detail: "", icon: .symbol("rectangle.stack"), operation: .enter(.sessions)))
        if let connection = owner?.connection ?? connections.first(where: { $0.host == .local }), connection.canStop {
            commands.append(PaletteEntry(id: .stopServer, order: PaletteEntry.CommandOrder.stopServer.rawValue, title: connection.host == .local ? "Stop Local Server" : "Stop Server on \(connection.host.label)", detail: "", operation: .run { [weak self, weak owner, weak connection] in
                guard let self, let connection else { return }
                confirmStopServer(connection, owner: owner)
            }))
        }
        return sessionEntries(owner: owner) + (owner.map { PaletteEntry.panes($0) + PaletteEntry.people($0) + PaletteEntry.runtimes($0) } ?? [])
            + hosts.map { hostEntry($0, detail: "Connect") }
            + commands.sorted { $0.order < $1.order }
    }
    private func hostEntry(_ host: Host, detail: String = "", shortcut: String = "") -> PaletteEntry {
        PaletteEntry(id: .host(host), title: host.label, detail: detail, shortcut: shortcut, icon: .symbol("globe"),
                     operation: .run { [routes] in routes.connect(host) })
    }

    func connectEntries(query: String, invalid: Bool) -> [(entry: PaletteEntry, offsets: [[Int]])] {
        var result: [(PaletteEntry, [[Int]])] = []
        if !query.isEmpty, !invalid {
            result.append((PaletteEntry(id: .connectTyped, title: "Connect to " + query, detail: "", shortcut: "↩", icon: .symbol("globe"), operation: .connectTyped(query)), [[], []]))
        }
        let now = Date()
        result += routes.recent.entries.compactMap { recent -> (PaletteEntry, [[Int]])? in
            let entry = hostEntry(recent.host, shortcut: relativeTime(recent.date, now: now))
            guard !query.isEmpty else { return (entry, [[], [], []]) }
            return PaletteEntry.ranked([entry], query: query).first
        }
        if query.isEmpty {
            result.append((PaletteEntry(id: .pairHint, title: "Paste a pairing code: Pair Server…", detail: "", operation: .enter(.pair(nil))), [[], []]))
        }
        if query.isEmpty, !routes.recent.isEmpty {
            result.append((PaletteEntry(id: .clearRecent, title: "Clear Recent Hosts", detail: "", operation: .clearRecent), [[], []]))
        }
        return result
    }

}

@MainActor private let relativeFormatter: RelativeDateTimeFormatter = {
    let formatter = RelativeDateTimeFormatter()
    formatter.dateTimeStyle = .named
    formatter.unitsStyle = .full
    return formatter
}()

@MainActor private func relativeTime(_ date: Date, now: Date) -> String {
    let seconds = max(0, Int(now.timeIntervalSince(date)))
    if seconds < 60 { return "Just now" }
    if seconds < 3600 { return "\(seconds / 60) m ago" }
    if seconds < 86400 { return "\(seconds / 3600) h ago" }
    let days = seconds / 86400
    return relativeFormatter.localizedString(from: days < 7 ? DateComponents(day: -days) : DateComponents(weekOfMonth: -(days / 7)))
}
