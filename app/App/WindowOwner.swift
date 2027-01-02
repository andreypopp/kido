import AppKit
import KidoPairing
import KoClientKit
import QuickLookUI
import KoClient
import KoModel
import PaneGeometry
import SidebarFeed

extension NSScreen {
    var displayID: UInt32? { (deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value }
}

class OwnerWindow: NSWindow {
    #if KIDO_VISUAL
    var visualDrag: ((NSEvent) -> Void)?
    override func performDrag(with event: NSEvent) {
        if let visualDrag { visualDrag(event) }
        else { super.performDrag(with: event) }
    }
    #endif
    override func acceptsPreviewPanelControl(_ panel: QLPreviewPanel!) -> Bool {
        MainActor.assumeIsolated { ImagePreview.shared.ready }
    }
    override func beginPreviewPanelControl(_ panel: QLPreviewPanel!) {
        MainActor.assumeIsolated { ImagePreview.shared.begin(panel) }
    }
    override func endPreviewPanelControl(_ panel: QLPreviewPanel!) {}

    var covered: Bool { (delegate as? WindowOwner)?.recordCover != nil && !(self is FloatWindow) }

    var allowsPaneInput: Bool {
        guard let app = NSApp.delegate as? AppDelegate else { return true }
        return isKeyWindow || (app.palettePanel == nil && app.sessionMenuPanel == nil)
    }
    override func sendEvent(_ event: NSEvent) {
        if CommandScope.consumes(event, menu: NSApp.mainMenu) { return }
        if event.type == .otherMouseDown || event.type == .otherMouseUp, event.buttonNumber == 3 || event.buttonNumber == 4 {
            if event.type == .otherMouseDown, allowsPaneInput, attachedSheet == nil { (delegate as? WindowOwner)?.go(event.buttonNumber == 3 ? .back : .forward) }
            return
        }
        if !allowsPaneInput, [.keyDown, .keyUp, .flagsChanged].contains(event.type) { return }
        super.sendEvent(event)
    }
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if CommandScope.consumes(event, menu: NSApp.mainMenu) { return true }
        guard allowsPaneInput else { return false }
        if let pane = PaneView.owner(firstResponder), pane.webviewFocused {
            if pane.performKeyEquivalent(with: event) { return true }
            if event.modifierFlags.contains(.command), NSApp.mainMenu?.performKeyEquivalent(with: event) == true { return true }
        }
        return super.performKeyEquivalent(with: event)
    }

    var focusChanged: (NSResponder?, NSResponder?) -> Void = { _, _ in }
    private(set) static weak var keyWindow: NSWindow?
    static var inputWindow: OwnerWindow? {
        var host = keyWindow
        while let window = host, !(window is OwnerWindow) { host = (window as? PalettePanel)?.focusWindow ?? window.sheetParent }
        return host as? OwnerWindow
    }
    private static var pendingResign: DispatchWorkItem?
    private static let keyObserver = NotificationCenter.default.addObserver(forName: NSWindow.didBecomeKeyNotification, object: nil, queue: .main) { note in
        let window = note.object as? NSWindow
        MainActor.assumeIsolated { changeKeyWindow(window) }
    }
    private static let resignObserver = NotificationCenter.default.addObserver(forName: NSWindow.didResignKeyNotification, object: nil, queue: .main) { note in
        let window = note.object as? NSWindow
        MainActor.assumeIsolated {
            guard let window, window === keyWindow else { return }
            scheduleResync()
        }
    }
    private static func scheduleResync() {
        pendingResign?.cancel()
        let repaint = DispatchWorkItem { changeKeyWindow(NSApp.keyWindow) }
        pendingResign = repaint
        DispatchQueue.main.async(execute: repaint)
    }
    private static let menuObservers = [NSMenu.didBeginTrackingNotification, NSMenu.didEndTrackingNotification].map { name in
        NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { notification in
            let end = notification.name == NSMenu.didEndTrackingNotification
            MainActor.assumeIsolated {
                note("menu tracking \(end ? "end" : "begin") key=\(NSApp.keyWindow.map { String(describing: type(of: $0)) } ?? "none")")
                if end, NSApp.keyWindow !== keyWindow { scheduleResync() }
            }
        }
    }
    static var focusedPane: PaneView? { PaneView.owner(inputWindow?.firstResponder) }
    var isInputWindow: Bool { Self.inputWindow === self }
    override convenience init(contentRect: NSRect, styleMask: NSWindow.StyleMask, backing: NSWindow.BackingStoreType, defer flag: Bool) {
        self.init(contentRect: contentRect, styleMask: styleMask, backing: backing, defer: flag, input: true)
    }
    init(contentRect: NSRect, styleMask: NSWindow.StyleMask, backing: NSWindow.BackingStoreType, defer flag: Bool, input: Bool) {
        super.init(contentRect: contentRect, styleMask: styleMask, backing: backing, defer: flag)
        #if KIDO_VISUAL || KIDO_STRESS
        if input { Self.keyWindow = self }
        #endif
        _ = Self.keyObserver
        _ = Self.resignObserver
        _ = Self.menuObservers
    }
    #if KIDO_VISUAL || KIDO_STRESS
    func testInput(_ input: Bool) {
        if input { Self.keyWindow = self }
        else if isInputWindow { Self.keyWindow = nil }
    }
    #endif
    private static func changeKeyWindow(_ window: NSWindow?) {
        pendingResign?.cancel()
        pendingResign = nil
        let previousWindow = keyWindow, previousInput = inputWindow
        keyWindow = window
        if previousWindow !== window {
            note("key window changed class=\(window.map { String(describing: type(of: $0)) } ?? "none") kido=\(inputWindow != nil)")
        }
        // A sheet takes the keyboard without a word to the delegate of its window.
        if previousInput !== inputWindow { (NSApp.delegate as? AppDelegate)?.voice.changed() }
        if previousInput !== inputWindow || inputWindow != nil && (previousWindow === previousInput) != (keyWindow === inputWindow) { repaintFocus() }
    }
    private static func repaintFocus() {
        for case let host as OwnerWindow in NSApp.windows where !(host is FloatWindow) {
            host.focusChanged(host.firstResponder, host.firstResponder)
        }
    }
    private var nested = 0
    // Ending a field editor's session first makes the window itself first
    // responder, through this method.
    override func makeFirstResponder(_ responder: NSResponder?) -> Bool {
        if !Sidebar.allowsFirstResponder(responder, in: self) { return false }
        if covered, let view = Sidebar.focusView(responder), let session = (delegate as? WindowOwner)?.session,
           view.isDescendant(of: session) { return false }
        if let pane = PaneView.owner(responder) {
            if covered { return false }
            if pane.isHiddenOrHasHiddenAncestor {
                note("focus refused pane=\(pane.pane) hidden")
                return false
            }
            // WebKit asks for its web view when a page's script focuses an element.
            if nested == 0, let browser = pane.webviewView?.browser, responder === browser, !pane.webviewFocused { return false }
        }
        let old = firstResponder, owner = PaneView.owner(old)
        nested += 1
        let accepted = super.makeFirstResponder(responder)
        nested -= 1
        guard accepted, old !== firstResponder else { return accepted }
        if nested == 0, let owner, owner !== PaneView.owner(firstResponder) { owner.endCopy() }
        focusChanged(old, firstResponder)
        return accepted
    }
}

private class AlertEscape: NSView {
    var button: NSButton?
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        guard event.charactersIgnoringModifiers == "\u{1b}", event.modifierFlags.intersection([.command, .control, .option]).isEmpty else { return false }
        button?.performClick(nil)
        return true
    }
}

@MainActor final class WindowOwner: NSObject, NSWindowDelegate, NSMenuItemValidation {
    #if KIDO_VISUAL
    static var welcomeTimeout: TimeInterval = 20
    static var visualPreparedUploads = 0
    #else
    static let welcomeTimeout: TimeInterval = 20
    #endif
    let runtime: GhosttyRuntime
    private(set) var connection: Connection
    var host: Host { connection.host }
    private let preferences: UserDefaults?
    private var sessionPreferenceKey: String {
        switch host {
        case .local: "unix:" + connection.serverDir
        case .remote(let destination): "ssh:" + destination
        case .tls(let name): "tls:" + name.value
        }
    }
    private var keptSession: KoKeptSession? {
        get {
            (preferences?.dictionary(forKey: "lastSessions")?[sessionPreferenceKey] as? Data)
                .flatMap { try? JSONDecoder().decode(KoKeptSession.self, from: $0) }
        }
        set {
            guard let preferences else { return }
            var sessions = preferences.dictionary(forKey: "lastSessions") as? [String: Data] ?? [:]
            let encoded = newValue.flatMap { try? JSONEncoder().encode($0) }
            guard sessions[sessionPreferenceKey] != encoded else { return }
            sessions[sessionPreferenceKey] = encoded
            preferences.set(sessions, forKey: "lastSessions")
        }
    }
    private var frames: WindowFrames { WindowFrames(preferences: preferences) }
    private var frameSave: DispatchWorkItem?
    private var hostFocusChanged: (NSResponder?, NSResponder?) -> Void = { _, _ in }
    private var changingFullScreen = false
    private var floatAnchorFrame: CGRect?
    let ownerID = String(UUID().uuidString.prefix(8))
    enum DialCause {
        case launch, newWindow, newSession, reopen, remoteRequest, reconnect, serverRestart
        var label: String {
            switch self {
            case .launch: "launch"
            case .newWindow: "new window"
            case .newSession: "new session"
            case .reopen: "reopen"
            case .remoteRequest: "remote request"
            case .reconnect: "reconnect"
            case .serverRestart: "server restart"
            }
        }
    }
    private(set) var alive = true
    private(set) var generation = 0
    private var connectionGeneration: Int?
    var requestConnectionSheet: (Connection) -> Bool = { _ in false }
    private var connectionSheet: (Connection, Connection.SheetClaim)?
    private var dialCause: DialCause
    private var attachStart: ContinuousClock.Instant?
    private var initial: DispatchWorkItem?
    var menuChanged: () -> Void = {}
    var becameKey: () -> Void = {}
    var pageMoved: () -> Void = {}
    var paletteDestination: (Snapshot.Position) -> WindowOwner? = { _ in nil }
    var initialDestination: (InitialTarget) -> WindowOwner? = { _ in nil }
    var onClose: () -> Void = {}
    var isOnlyWindow: () -> Bool = { true }
    var snapshotReceived: () -> Void = {}
    private(set) var window: NSWindow!
    private var banner: Banner!
    fileprivate var session: SessionView?
    private var attachment = Attachment.inactive { didSet {
        if oldValue.client !== attachment.client {
            if let client = oldValue.client { connection.unregister(client) }
            if let client = attachment.client { connection.register(client) }
        }
        sidebar.tabs.needsDisplay = true
    } }
    let sidebar: Sidebar
    let notices: Notices
    let reorder = Reorder()
    // What `receive` makes of the core's model, set in one place.
    private struct Received {
        var ko: KoModel?
        var model = SessionModel()
        var snapshot: Snapshot?
        var projection = PaneProjection(nil)
    }
    private var received = Received()
    private(set) var shownWindow: WindowID?
    private var model: SessionModel {
        guard let shownWindow, let koModel,
              let location = koModel.layout.layout.openSessions.first(where: { $0.windows.contains { $0.id == shownWindow } }) else { return received.model }
        var value = received.model
        value.session = location.id
        value.window = shownWindow
        value.windows = location.windows.map { SessionModel.Window(id: $0.id, name: $0.name) }
        return value
    }
    private(set) weak var floatOwner: WindowOwner?
    private var departing = false
    var reconcileFloats: () -> Void = {}

    static func reconcileFloats(_ owners: [WindowOwner]) {
        var changed: [WindowOwner] = []
        for owner in owners {
            guard let instance = owner.snapshot?.serverInstance,
                  let elected = owners.first(where: { $0.alive && !$0.departing && $0.connection === owner.connection && $0.snapshot?.serverInstance == instance }) else { owner.floatOwner = nil; continue }
            if owner.floatOwner !== elected { changed.append(owner) }
            owner.floatOwner = elected
        }
        for owner in changed where owner.alive && owner.floatOwner === owner {
            if let ko = owner.koModel {
                owner.session?.update(ko.layout.layout.openSessions, shown: owner.model.window, selected: ko.selection.pane, marks: ko.runtimeMarks)
            }
        }
        for owner in owners where owner.floatOwner !== owner {
            if let source = owner.session, let target = owner.floatOwner?.session { target.adoptFloats(from: source) }
        }
        for owner in changed where owner.alive { owner.session?.refreshFloats() }
    }
    private static func nativeOwner(_ native: NSWindow, at point: NSPoint) -> WindowOwner? {
        guard let owner = native.delegate as? WindowOwner, owner.window === native, owner.alive,
              native.isVisible, !native.isMiniaturized, native.frame.contains(point) else { return nil }
        return owner
    }

    func floatDropView(at point: CGPoint, pane: PaneID, windows: [NSWindow] = NSApp.orderedWindows) -> WindowView? {
        guard let instance = snapshot?.serverInstance,
              let source = koModel?.layout.layout.locate(pane)?.session.id else { return nil }
        for native in windows {
            guard let owner = Self.nativeOwner(native, at: point),
                  owner.connection === connection, owner.snapshot?.serverInstance == instance, owner.model.session == source,
                  owner.banner.isHidden,
                  let shown = owner.model.window, owner.koModel?.layout.layout.window(shown)?.effectiveZoom == nil,
                  let view = owner.session?.windows[shown], !view.isHidden else { continue }
            return view
        }
        return nil
    }

    var keyHeir: NSWindow {
        NSApp.orderedWindows.first { native in
            guard let other = native.delegate as? WindowOwner, other.window === native, other.alive, native.isVisible, native.isOnActiveSpace else { return false }
            return other.connection === connection && other.snapshot?.serverInstance == snapshot?.serverInstance
        } ?? window
    }

    var koModel: KoModel? { received.ko }
    var snapshot: Snapshot? { received.snapshot }
    var projection: PaneProjection { received.projection }
    private var pendingJump: (pane: PaneID, record: ShownRecord?, deadline: Date)?

    func jumpWhenPlaced(_ pane: PaneID, record: ShownRecord? = nil) {
        selectionIntent += 1
        pendingJump = (pane, record, Date().addingTimeInterval(2))
    }

    /// With a record, what a click on the record's sidebar row does.
    func jump(to position: Snapshot.Position, record: ShownRecord?, selectionAlreadyRequested: Bool = false) {
        guard let record, let instance = snapshot?.serverInstance else {
            return perform(.jump(position), selectionAlreadyRequested: selectionAlreadyRequested)
        }
        let target = SessionMenuRow.Target(place: connection.id, instance: instance, session: position.session)
        sidebar.list.activateDestination(.init(target: target, selection: .pane(position, record: record)), .pane)
    }
    struct History {
        private(set) var idSpace: IDSpace?
        var navigation = NavigationHistory()
        var sessionPanes: [SessionID: PaneID] = [:]
        var seen: KoSeen?

        mutating func join(_ idSpace: IDSpace) -> Bool {
            if let current = self.idSpace, current != idSpace {
                self = History(idSpace: idSpace)
                return false
            }
            self.idSpace = idSpace
            return true
        }
    }
    private var histories: [Host: History] = [:]
    private var history: NavigationHistory {
        get { histories[host]?.navigation ?? NavigationHistory() }
        set { histories[host]?.navigation = newValue }
    }
    private var editor: LayoutEditor?
    private enum ReconnectBanner {
        case waiting(Task<Void, Never>), shown
    }
    private var reconnectBanner: ReconnectBanner?
    var welcomed: Bool { if case .welcomed = attachment { true } else { false } }
    struct InitialTarget: Equatable {
        var instance: ServerInstance
        let session: SessionID
        enum Intent: Equatable { case session(focus: SelectionFocus?), pane(Snapshot.Position, record: ShownRecord?, focus: SelectionFocus?), newWindow(NewPaneProgram) }
        let intent: Intent
        init(instance: ServerInstance, session: SessionID, selection: SessionDestination.Selection = .session, focus: SelectionFocus? = .pane) {
            self.instance = instance; self.session = session
            intent = switch selection { case .session: .session(focus: focus); case .pane(let position, let record): .pane(position, record: record, focus: focus) }
        }
        init(instance: ServerInstance, session: SessionID, newWindow: NewPaneProgram) {
            self.instance = instance; self.session = session; intent = .newWindow(newWindow)
        }
        func withoutFocus() -> Self {
            switch intent {
            case .session: .init(instance: instance, session: session, focus: nil)
            case .pane(let position, let record, _): .init(instance: instance, session: session, selection: .pane(position, record: record), focus: nil)
            case .newWindow: self
            }
        }
        func matches(_ selection: KoSchema.Selection) -> Bool {
            guard selection.session == session else { return false }
            switch intent { case .session, .newWindow: return true; case .pane(let position, _, _): return selection.pane == position.pane }
        }
    }
    private enum InitialSelection {
        case automatic
        case create, creating
        case requested(InitialTarget)
        case awaiting(InitialTarget, request: UInt64)
        case restoring(InitialTarget), awaitingRestore(InitialTarget, request: UInt64)
        case selected(InitialTarget, VisitCause)
        case complete
    }
    private var initialSelection = InitialSelection.automatic
    private var transition: RecordTransition?
    var recordCover: RecordCover? { transition?.cover }

    @MainActor private final class RecordTransition {
        final class Target {
            let page: WebviewPaneView
            let pick: PendingRecordPick
            init(page: WebviewPaneView, pick: PendingRecordPick) { self.page = page; self.pick = pick }
        }
        enum Stage {
            case capturing
            case selecting(Target?)
            case leaving(UInt64, Target?)
            case waiting(Target)
            case presenting(Target)
        }
        let cover: RecordCover
        var stage = Stage.capturing
        init(_ cover: RecordCover) { self.cover = cover }
        var target: Target? {
            switch stage {
            case .capturing: nil
            case .selecting(let old), .leaving(_, let old): old
            case .waiting(let target), .presenting(let target): target
            }
        }
        func supersede() {
            if case .capturing = stage { return }
            target?.page.interruptedPick = nil
            stage = .selecting(target)
        }
    }

    private var previewPick: (Snapshot.Position, ShownRecord)? {
        guard transition != nil else { return nil }
        switch initialSelection {
        case .requested(let target), .awaiting(let target, _), .selected(let target, _):
            guard case .pane(let position, let record?, _) = target.intent else { return nil }
            return (position, record)
        default: return nil
        }
    }

    private func uncoverRecord(focus: Bool) {
        guard let transition else { return }
        let restore = focus && window.firstResponder === transition.cover && window.attachedSheet == nil
        transition.target?.page.interruptedPick = nil
        self.transition = nil
        transition.cover.removeFromSuperview()
        if restore { focusSelected() }
        attend()
        menuChanged()
    }

    private func retireRecordPage(_ target: RecordTransition.Target) {
        let page = target.page
        page.interruptedPick = nil
        guard let pane = page.pane, pane.webviewView === page else { return }
        if page.answers.isEmpty { pane.releaseWebview() }
        else { page.refusePick() }
    }

    private func replaceRecordPage(_ target: RecordTransition.Target) {
        guard let transition, transition.target === target else { return }
        let page = target.page, pick = target.pick
        transition.supersede()
        defer { uncoverRecord(focus: true) }
        guard let session, let pane = session.pane(pick.key.pane), pane.window === window,
              !pane.isHiddenOrHasHiddenAncestor else { return retireRecordPage(target) }
        if pane.webviewView === page {
            guard page.answers.isEmpty else {
                pendingRecordPick = nil
                page.refusePick()
                return
            }
            pane.releaseWebview()
        }
        if pane.webviewView == nil {
            pendingRecordPick = .init(key: pick.key, record: pick.record)
            session.updateSurface(pane)
            pane.layoutPage()
        }
    }

    private func presentRecord(_ target: RecordTransition.Target) {
        guard let transition, transition.target === target else { return }
        let page = target.page
        guard page.selectedRecord?.id == target.pick.record else {
            transition.supersede()
            page.refusePick()
            uncoverRecord(focus: true)
            return
        }
        transition.stage = .presenting(target)
        page.presentPick(in: window) { [weak self, weak target] presented in
            guard let self, let target, case .presenting(let current)? = self.transition?.stage, current === target else { return }
            guard presented, session?.activePane?.webviewView === target.page,
                  target.page.selectedRecord?.id == target.pick.record else { return replaceRecordPage(target) }
            uncoverRecord(focus: true)
        }
    }

    private struct PendingRecordPick {
        let id = UUID()
        let key: Connection.PaneKey
        let record: String
    }
    private var pendingRecordPick: PendingRecordPick? {
        didSet { if oldValue?.id != pendingRecordPick?.id { sidebar.list.shownRecordsChanged() } }
    }
    private(set) var openingSessions = SessionOpening()
    static let openingFailureBody = "The reason is in the server's log."
    private var attachingTitle: String?
    func selectInitially(_ target: InitialTarget) {
        guard !openingSessions.contains(target.session) else { return }
        if welcomed { seedHistory() }
        selectionIntent += 1
        supersedeIntent()
        pendingRecordPick = nil
        initialSelection = .requested(target)
        if let transition {
            transition.supersede()
            refreshSidebar()
        } else if case .pane(let position, .some, let focus) = target.intent,
                  let session, let page = session.webview(position.pane), page.presented, page.isHiddenOrHasHiddenAncestor,
                  case .tiled? = koModel?.layout.layout.locate(position.pane)?.place {
            let cover = RecordCover(over: session)
            transition = RecordTransition(cover)
            for pane in session.retainedPanes where pane.window === window { pane.webviewView?.cancelMenu() }
            if focus == .pane || PaneView.owner(window.firstResponder) != nil { window.makeFirstResponder(cover) }
            refreshSidebar()
            attend()
            cover.capture(session) { [weak self, weak cover] in
                guard let self, let transition, transition.cover === cover, case .capturing = transition.stage else { return }
                transition.stage = .selecting(nil)
                receiveSoon()
            }
            return
        }
        if attachment.client != nil { receiveSoon() }
    }
    func showsOrRequests(_ target: InitialTarget) -> Bool {
        switch initialSelection {
        case .requested(let pending), .awaiting(let pending, _), .restoring(let pending), .awaitingRestore(let pending, _), .selected(let pending, _): return pending.instance == target.instance && pending.session == target.session
        default: return snapshot?.serverInstance == target.instance && snapshot?.client.session == target.session
        }
    }
    enum SwitchIntent { case session(InitialTarget), create }
    func switchConnection(_ next: Connection, intent: SwitchIntent) {
        guard alive, connection !== next else { return }
        Notifier.shared.forget(self)
        departing = true
        reconcileFloats()
        invalidate()
        floatOwner = nil
        connection = next
        pendingRecordPick = nil
        departing = false
        connectionGeneration = nil
        shownWindow = nil
        pendingJump = nil
        navigationModel = SessionModel()
        refreshSidebar()
        layoutSeen = .none
        pendingNewSession = false
        initialSelection = .automatic
        switch intent {
        case .session(let target):
            if case .pane = target.intent { initialSelection = .requested(target) }
            else { initialSelection = .restoring(target) }
            attachingTitle = next.model?.layout.layout.openSessions.first { $0.id == target.session }?.name
        case .create:
            attachingTitle = nil
            initialSelection = .create
        }
        Notifier.shared.register(self)
        connecting()
        connectionChanged()
        Notifier.shared.attendanceChanged()
        snapshotReceived()
    }
    private func resetInitialSelection() {
        switch initialSelection {
        case .automatic, .create, .requested, .restoring: break
        case .creating: initialSelection = .create
        case .awaiting(let target, _): initialSelection = .requested(target)
        case .selected(let target, let cause):
            initialSelection = cause == .automatic ? .restoring(target) : .requested(target)
        case .awaitingRestore(let target, _): initialSelection = .restoring(target)
        case .complete:
            if let snapshot {
                initialSelection = .restoring(.init(instance: snapshot.serverInstance, session: snapshot.client.session))
            } else { initialSelection = .automatic }
        }
    }
    private var receiving = false
    private var needsRestart: Bool {
        switch connection.state {
        case .mismatch, .refused, .security, .stopping, .stoppedByUser: true
        default: false
        }
    }
    var canNavigate: Bool { alive && !needsRestart && snapshot != nil }
    private var pendingNewSession = false
    private enum LayoutSeen { case none, empty, session }
    private var layoutSeen = LayoutSeen.none
    private var navigationModel = SessionModel()
    private enum Target { case pane(Snapshot.Position), window(SessionID, WindowID) }
    private var focusTarget: Target?
    private var selectionIntent = 0
    private enum WindowDirection {
        case next, previous
        init(next: Bool) { self = next ? .next : .previous }
    }
    enum VisitCause: Equatable {
        case user, automatic
        case relocated(from: Snapshot.Position)
        case history(NavigationHistory.Step, to: Snapshot.Position)

        var userVisit: Bool {
            switch self { case .user, .relocated: true; case .automatic, .history: false }
        }
    }
    private struct SelectionWait {
        var focus: SelectionFocus
        var cause = VisitCause.automatic
        var request: UInt64?
        var directions: [WindowDirection] = []
    }
    private enum NavigationPhase {
        case idle, selecting(PaneID, SelectionWait), waiting(SelectionWait)
        var wait: SelectionWait? {
            get {
                switch self {
                case .idle: nil
                case .selecting(_, let wait), .waiting(let wait): wait
                }
            }
            set {
                guard let newValue else { return }
                switch self {
                case .idle: break
                case .selecting(let pane, _): self = .selecting(pane, newValue)
                case .waiting: self = .waiting(newValue)
                }
            }
        }
        var request: UInt64? { wait?.request }
        mutating func sent(_ request: UInt64) { wait?.request = request }
        var isIdle: Bool { if case .idle = self { true } else { false } }
        mutating func enqueue(_ direction: WindowDirection, focus: SelectionFocus, cause: VisitCause) -> Bool {
            guard !isIdle else { return false }
            wait?.focus = focus
            wait?.cause = cause
            wait?.directions.append(direction)
            return true
        }
    }
    private var navigationPhase = NavigationPhase.idle
    private(set) var preparedAlert: (alert: NSAlert, host: NSWindow, respond: (NSApplication.ModalResponse) -> Void)?
    var sheet: NSWindow? { window.attachedSheet ?? session?.hostWindows.lazy.compactMap(\.hostedSheet).first }

    var attended: Bool {
        var attended = NSApp.isActive && (isKeyHost && !inputWindow.isMiniaturized && inputWindow.occlusionState.contains(.visible) || session?.hostWindows.contains { $0.isVisible && !$0.isMiniaturized && !$0.content.isHidden } == true)
        #if KIDO_VISUAL || KIDO_STRESS
        attended = testAttended ?? attended
        #endif
        return attended
    }

    func owns(_ other: NSWindow?) -> Bool { other != nil && (other === window || session?.hostWindows.contains { $0 === other } == true) }
    private var movingFloat: WindowView? { session?.floatLayers.values.first { $0.movingFloat != nil } }
    var isKeyHost: Bool { window.isKeyWindow || session?.hostWindows.contains { $0.isKeyWindow } == true }
    var inputWindow: NSWindow { session?.hostWindows.first { $0.isInputWindow } ?? window }
    var inputResponder: NSResponder? { inputWindow.firstResponder }

    private var shownPanes: [PaneID] {
        guard banner.isHidden else { return [] }
        return (session?.retainedPanes ?? []).filter { pane in
            guard !pane.isHiddenOrHasHiddenAncestor, let host = pane.window, !host.isMiniaturized else { return false }
            if host is FloatWindow { return host.isVisible }
            return host === window && transition == nil
        }.map(\.pane)
    }

    var attendedPanes: [PaneID] {
        guard attended else { return [] }
        var mainAttended = window.isKeyWindow
        #if KIDO_VISUAL || KIDO_STRESS
        if let testAttended { mainAttended = testAttended }
        #endif
        return shownPanes.filter { session?.pane($0)?.window is FloatWindow || mainAttended }
    }

    private var presented: (instance: ServerInstance, panes: [PaneID])?
    var displayedInstance: ServerInstance? { presented?.instance }
    private var observed: Notifier.Seen?

    // The server's focus: the window is key in the active app and a pane of the shown window has
    // the keyboard. The sidebar, a palette and a sheet take it away.
    private var reportedFocus: Bool?
    private func reportFocus() {
        guard let client = attachment.client else { return }
        let pane = inputResponder.flatMap(PaneView.owner)
        let focused = NSApp.isActive && isKeyHost && inputWindow.attachedSheet == nil && (inputWindow as? FloatWindow)?.hostedSheet == nil
            && (transition == nil || inputWindow is FloatWindow)
            && pane.map { !$0.isHiddenOrHasHiddenAncestor && session?.contains($0) == true } == true
        guard focused != reportedFocus else { return }
        reportedFocus = focused
        try? client.focus(focused)
    }

    @objc private func attend() {
        reportFocus()
        Notifier.shared.observeSeen(host: host)
        Notifier.shared.update(host: host)
    }

    func observeSeen() {
        guard let client = attachment.client, let instance = displayedInstance else { return }
        let seen = Notifier.shared.seen(host: host, instance: instance)
        guard seen != observed else { return }
        observed = seen
        try? client.observe(seen.shown, instance: instance.description, attending: seen.attending)
    }

    private enum Attachment {
        case inactive
        case absent
        case awaiting(KoClient)
        case welcomed(KoClient, checkedPreference: Bool)
        case failed(KoClient)
        case retrying(KoClient, detail: String)

        var client: KoClient? {
            switch self {
            case .inactive, .absent: nil
            case .awaiting(let client), .welcomed(let client, _), .failed(let client), .retrying(let client, _): client
            }
        }
    }

    private let openBrowser: (URL) -> Void
    private var hostTitle: String { host.label }
    private func placeTitle(_ title: String) -> String { host == .local ? title : "\(hostTitle) / \(title)" }

    func openLink(_ text: String) {
        let url = URL(string: text)
        let scheme = url?.scheme?.lowercased()
        let fileHost = url?.host ?? ""
        var hostname = [CChar](repeating: 0, count: Int(MAXHOSTNAMELEN))
        let ownHost = gethostname(&hostname, hostname.count) == 0
            ? String(decoding: hostname.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self)
            : nil
        let localFile = host == .local && scheme == "file" && url?.path.hasPrefix("/") == true
            && url?.user == nil && url?.password == nil && url?.port == nil
            && (fileHost.isEmpty || fileHost == "localhost" || fileHost == ownHost)
        guard let url, scheme == "http" || scheme == "https" || localFile else {
            let message = "Only HTTP, HTTPS, and local file links in local windows can be opened: \(text)"
            notice("Unsupported link", message)
            return
        }
        openBrowser(url)
    }

    init(connection: Connection, runtime: GhosttyRuntime, cause: DialCause = .launch, preferences: UserDefaults? = background ? nil : .standard, openBrowser: @escaping (URL) -> Void = { if !background { NSWorkspace.shared.open($0) } }) {
        self.preferences = preferences
        self.openBrowser = openBrowser
        self.connection = connection
        dialCause = cause
        if case .newSession = cause { pendingNewSession = true }
        self.runtime = runtime
        notices = Notices(runtime: runtime)
        sidebar = Sidebar(metrics: SidebarMetrics(runtime.values.sidebar))
        super.init()
        floatOwner = self
        NotificationCenter.default.addObserver(self, selector: #selector(attend), name: NSApplication.didBecomeActiveNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(attend), name: NSApplication.didResignActiveNotification, object: nil)
        window = AppWindow(
            contentRect: NSRect(x: 0, y: 0, width: 900, height: 560),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false)
        window.delegate = self
        Notifier.shared.register(self)
        window.isReleasedWhenClosed = false
        window.title = hostTitle
        window.collectionBehavior = .fullScreenPrimary
        window.contentMinSize = Sidebar.minSize
        let width = background ? 292 : UserDefaults.standard.object(forKey: "nativeSidebarWidth") as? Double ?? 292
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.titlebarSeparatorStyle = .none
        updateAppearance()
        window.contentViewController = sidebar
        let toolbar = NSToolbar(identifier: "KidoSidebar-\(ownerID)")
        toolbar.delegate = sidebar
        toolbar.displayMode = .iconOnly
        toolbar.allowsUserCustomization = false
        window.toolbar = toolbar
        window.toolbarStyle = .unifiedCompact
        window.setContentSize(NSSize(width: 900, height: 560))
        window.contentView?.layoutSubtreeIfNeeded()
        sidebar.splitView.setPosition(max(sidebar.minSidebarWidth, min(sidebar.maxSidebarWidth, width)), ofDividerAt: 0)
        if !background { sidebar.isCollapsed = UserDefaults.standard.bool(forKey: "sidebarCollapsed") }
        sidebar.changed = { [weak self] change in
            switch change {
            case .layout: self?.menuChanged()
            case .filter: self?.refreshSidebar()
            }
        }
        sidebar.list.releaseFocus = { [weak self] in self?.perform(.releaseSideFocus, focus: .pane) }
        sidebar.list.onIntent = { [weak self] in self?.cancelInitialFocus(); self?.supersedeIntent() }
        sidebar.list.commandTarget = { [weak self] in self?.transition == nil ? self?.selectedPane : nil }
        sidebar.list.peopleSection.open = { [weak self] login in
            self?.sidebar.list.leave()
            self?.goToPerson(login)
        }
        sidebar.list.runtimeSection.start = { [weak self] in self?.startRuntime($0) }
        sidebar.list.runtimeSection.stop = { [weak self] in self?.shutDownRuntime($0) }
        sidebar.list.runtimeSection.open = { [weak self] key in
            guard let self, let runtime = self.runtime(key) else { return }
            sidebar.list.leave()
            (NSApp.delegate as? AppDelegate)?.showRuntimePalette(RuntimeMark.known(runtime, routed: false))
        }
        sidebar.list.reorder = reorder
        sidebar.tabs.reorder = reorder
        sidebar.tabs.move = { [weak self] in self?.submit($0) }
        sidebar.tabs.select = { [weak self] in self?.selectWindow($0) }
        sidebar.tabs.close = { [weak self] tab, force in
            guard let self else { return }
            if force, let window = koModel?.layout.layout.window(tab.id), window.panes.count == 1,
               let pane = window.panes.first, projection.items[pane]?.item.pane.rootCloseable == true {
                confirmClose(.pane(pane), name: projection.items[pane]?.item.rowTitle ?? tab.name, force: true)
            } else { confirmClose(.window(tab.id), name: tab.name) }
        }
        sidebar.tabs.addWindow.invoke = { [weak self] in self?.newWindow(running: .clicked(NSApp.currentEvent)) }
        sidebar.list.dragGeometryChanged = { [weak self] in self?.session?.views.forEach { $0.recheckSidebarDrag() } }
        sidebar.focusTerminal = { [weak self] in self?.focusSelected() }
        let focusChanged: (NSResponder?, NSResponder?) -> Void = { [weak self] old, next in
            guard let self else { return }
            session?.views.forEach { $0.updateFocusTreatment() }
            reportFocus()
            if old === next || session?.updating == true { return }
            if let pane = next as? PaneView, model.window.flatMap({ session?.windows[$0]?.active }) == pane.pane,
               old == nil || old is PaneView || old === window { return }
            supersedeIntent()
        }
        (window as? OwnerWindow)?.focusChanged = focusChanged
        hostFocusChanged = focusChanged
        banner = Banner(background: runtime.background, target: self, action: #selector(WindowOwner.start))
        banner.frame = sidebar.content.bounds
        sidebar.content.addSubview(banner)
        banner.changed = { [weak self] in self?.session?.outageBannerChanged() }
        notices.attach(column: sidebar.content)
        NotificationCenter.default.addObserver(self, selector: #selector(showConfigError), name: GhosttyRuntime.configErrorChanged, object: runtime)
        showConfigError()
        window.center()
        if let main = NSScreen.main?.visibleFrame {
            let open = NSApp.windows.compactMap { other -> CGRect? in
                guard let owner = other.delegate as? WindowOwner, owner !== self,
                      owner.alive,
                      !other.styleMask.contains(.fullScreen), !other.isMiniaturized else { return nil }
                return other.frame
            }
            window.setFrame(WindowFrames.place(saved: frames.frame(), centered: window.frame,
                                               screens: NSScreen.screens.map(\.visibleFrame), main: main, open: open), display: false)
        }
        if !background {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        }
        menuChanged()
    }

    func updateAppearance() {
        let background = runtime.background
        window.backgroundColor = runtime.chromeTheme.paper
        sidebar.terminalHost.wantsLayer = true
        sidebar.terminalHost.layer?.backgroundColor = runtime.unfocusedPaper.cgColor
        sidebar.content.wantsLayer = true
        sidebar.content.layer?.backgroundColor = background.cgColor
        banner?.background = background
        notices.updateAppearance()
        let dark = background.isDark
        let theme = (background: background, appearance: NSAppearance(named: dark ? .darkAqua : .aqua))
        window.appearance = theme.appearance
        session?.hostWindows.forEach { $0.appearance = theme.appearance }
        notices.updateWindowAppearance(theme.appearance)
        sidebar.updateAppearance(runtime: runtime)
        session?.updateBackground()
        session?.updateWebview()
        if let client = attachment.client, client.rendersWebview != runtime.values.webview.enabled {
            invalidate(keepingSnapshot: true)
            dialCause = .reconnect
            connectionChanged()
        }
    }

    func window(_ window: NSWindow, willUseFullScreenPresentationOptions proposedOptions: NSApplication.PresentationOptions) -> NSApplication.PresentationOptions {
        proposedOptions.subtracting(.autoHideToolbar)
    }

    func windowWillEnterFullScreen(_ notification: Notification) {
        guard notification.object as? NSWindow === window else { return }
        saveFrame()
        changingFullScreen = true
    }
    func windowWillExitFullScreen(_ notification: Notification) { changingFullScreen = true }
    func windowDidFailToEnterFullScreen(_ window: NSWindow) { changingFullScreen = false }
    func windowDidFailToExitFullScreen(_ window: NSWindow) { changingFullScreen = false }
    func windowWillMiniaturize(_ notification: Notification) { if notification.object as? NSWindow === window { saveFrame() } }
    func windowDidEnterFullScreen(_ notification: Notification) { changingFullScreen = false; updateAppearance(); session?.views.forEach { $0.place() } }
    func windowDidExitFullScreen(_ notification: Notification) { changingFullScreen = false; updateAppearance(); session?.views.forEach { $0.place() } }

    private func saveFrame() {
        frameSave?.cancel()
        frameSave = nil
        guard alive, !changingFullScreen, !window.styleMask.contains(.fullScreen), !window.isMiniaturized else { return }
        frames.save(window.frame)
    }

    func windowDidMove(_ notification: Notification) {
        if let host = notification.object as? FloatWindow { host.content.logical?.hostChanged(host) }
        if notification.object as? NSWindow === window {
            let frame = window.frame
            if floatAnchorFrame?.size == frame.size, !changingFullScreen, !window.inLiveResize, banner.isHidden {
                session?.views.forEach { $0.freezeFloatOrigins() }
            }
            floatAnchorFrame = frame
            scheduleFrameSave()
        }
    }
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard let pane = (sender as? FloatWindow)?.content.pane else { return true }
        paneCommand(.close, pane)
        return false
    }

    func windowDidResize(_ notification: Notification) {
        if let host = notification.object as? FloatWindow { host.content.logical?.hostChanged(host) }
        if notification.object as? NSWindow === window {
            floatAnchorFrame = window.frame
            scheduleFrameSave()
        }
    }

    private func scheduleFrameSave() {
        frameSave?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.saveFrame() }
        frameSave = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25, execute: work)
    }

    func down(_ title: String, _ detail: String, button: String?, action: Selector = #selector(WindowOwner.start)) {
        cancelReconnectBanner()
        showBanner(title, detail, button: button, action: action)
    }

    private func showBanner(_ title: String, _ detail: String, button: String?, action: Selector) {
        guard alive else { return }
        sidebar.list.leave()
        banner.show(title, detail, button: button, action: action)
        refreshSidebar()
    }

    private var retryingLoss: (title: String, detail: String)? {
        switch connection.state {
        case .down(_, .retrying): return connection.failurePresentation
        case .up, .connecting(.directory):
            if case .retrying(_, let detail) = attachment { return ("Disconnected from \(hostTitle)", detail) }
            return nil
        default: return nil
        }
    }

    private func updateReconnectBanner() {
        guard retryingLoss != nil else {
            if case .shown = reconnectBanner { banner.isHidden = true; focusSelected() }
            cancelReconnectBanner()
            return
        }
        guard reconnectBanner == nil else { return }
        var wait: () async throws -> Void = { try await Task.sleep(for: .seconds(1)) }
        #if KIDO_VISUAL
        if let testReconnectWait { wait = testReconnectWait }
        #endif
        reconnectBanner = .waiting(Task { [weak self] in
            do { try await wait() } catch { return }
            guard let self, !Task.isCancelled else { return }
            guard let loss = retryingLoss else { return cancelReconnectBanner() }
            reconnectBanner = .shown
            showBanner(loss.title, loss.detail + "\nReconnecting…", button: host == .local ? "Start" : "Reconnect", action: #selector(start))
        })
    }

    private func cancelReconnectBanner() {
        if case .waiting(let task) = reconnectBanner { task.cancel() }
        reconnectBanner = nil
    }

    @objc private func showConfigError() {
        notices.showConfig()
    }

    @objc func start() {
        guard alive else { return }
        if requestConnectionSheet(connection) { return }
        dialCause = .reconnect
        if case .inactive = attachment { attachment = .absent }
        if case .up = connection.state, attachment.client == nil { connectionChanged() }
        else { connection.reconnect() }
    }

    func begin(_ cause: DialCause) {
        guard alive else { return }
        dialCause = cause
        if case .inactive = attachment { attachment = .absent }
        if case .idle = connection.state { connection.start() }
        else { connectionChanged() }
    }

    private func markAttach(_ step: String) {
        guard Timing.enabled, let start = attachStart else { return }
        Timing.emit(["t": "attach", "host": host.label, "step": step, "ms": Timing.milliseconds(since: start)])
        if step == "first-layout" { attachStart = nil }
    }

    func connectionChanged() {
        guard alive else { return }
        if let attachingTitle { sidebar.updateSessionTitle(openingSessions.latestName ?? attachingTitle, hostLabel: host == .local ? nil : host.label, starting: openingSessions.latestName != nil) }
        else { sidebar.updateSession(navigationModel, hostLabel: host == .local || navigationModel.session == nil ? nil : host.label, starting: openingSessions.latestName) }
        if case .inactive = attachment { return }
        if connectionGeneration != connection.generation {
            invalidate(keepingSnapshot: snapshot != nil || needsRestart)
            connectionGeneration = connection.generation
        }
        sidebar.tabs.needsLayout = true
        sidebar.tabs.needsDisplay = true
        if attachment.client == nil { window.title = attachingTitle.map { host == .local ? $0 : "\(hostTitle) / \($0)" } ?? hostTitle }
        switch connection.state {
        case .idle: break
        case .stopping: down("Stopping the ko server…", "", button: nil)
        case .stoppedByUser:
            down(host == .local ? "The local server is stopped." : "The server on \(host.label) is stopped.", "", button: host == .local ? "Start" : "Reconnect")
        case .connecting(let operation):
            switch operation {
            case .connect: connecting()
            case .directory(let endpoint):
                if attachment.client == nil {
                    attachStart = .now
                    dial(endpoint, cause: dialCause)
                }
            case .start: down("Starting the ko server…", "", button: nil)
            case .restart: down("Restarting the ko server…", "", button: nil)
            }
        case .up(let endpoint):
            if attachment.client == nil {
                updateReconnectBanner()
                attachStart = .now
                dial(endpoint, cause: dialCause)
            } else { ready() }
        case .down(let reason, let recovery):
            if let text = connection.failurePresentation {
                let button: String
                if case .restart = reason { button = "Reconnect" }
                else { button = host == .local ? "Start" : "Reconnect" }
                switch recovery {
                case .retrying: updateReconnectBanner()
                case .stopped: down(text.title, text.detail, button: button)
                }
            }
            if case .stopped = recovery { invalidate(keepingSnapshot: snapshot != nil) }
        case .mismatch:
            invalidate(keepingSnapshot: true)
            down("Disconnected from \(hostTitle)", "", button: "Reconnect")
        case .security(let failure, _):
            guard case .tls(let host) = host else { return }
            invalidate(keepingSnapshot: true)
            let alert = Self.securityAlert(host: host, failure: failure)
            down(alert.messageText, alert.informativeText, button: "Reconnect")

        case .refused(let message):
            invalidate(keepingSnapshot: true)
            down("The ko server refused the connection", message + (host == .local ? "\n\n" + Self.restartWarning : ""), button: host == .local ? Self.restartTitle : "Reconnect", action: #selector(start))
        case .changed(let failure):
            invalidate()
            down("Relaunch Kido.app", failure.message, button: nil)
        }
    }

    func forgetHistory(_ host: Host) { histories[host] = nil }

    func cancelConnectionSheet(_ connection: Connection) {
        guard connectionSheet?.0 === connection else { return }
        respondToAlert(.abort)
    }

    func presentConnectionSheet(_ connection: Connection, claim: Connection.SheetClaim) {
        guard alive, preparedAlert == nil, sheet == nil, connection.accepts(claim) else {
            connection.finishSheet(claim, dismissed: false)
            return
        }
        let alert: NSAlert
        switch connection.state {
        case .mismatch(let code, let server, let own, _):
            alert = Self.mismatchAlert(host: connection.host, code: code, server: server, own: own, serverDir: connection.serverDir)
        case .security(let failure, _):
            guard case .tls(let host) = connection.host else { connection.finishSheet(claim, dismissed: false); return }
            alert = Self.securityAlert(host: host, failure: failure)
        default: connection.finishSheet(claim, dismissed: false); return
        }
        connectionSheet = (connection, claim)
        prepareAlert(alert) { [weak self, weak connection] response in
            guard let connection, connection.accepts(claim) else { return }
            self?.connectionSheet = nil
            connection.finishSheet(claim, dismissed: response != .abort)
            guard let self, alive else { return }
            connectionChanged()
            guard response != .abort else { return }
            switch connection.state {
            case .mismatch:
                if response == .alertFirstButtonReturn {
                    if connection.host == .local { connection.restartServer() }
                    else { connection.start() }
                }
            case .security(let failure, _):
                if case .identity = failure, response == .alertFirstButtonReturn, case .tls(let host) = connection.host {
                    (NSApp.delegate as? AppDelegate)?.openPair(host)
                } else { close() }
            default: break
            }
        }
    }

    static func securityAlert(host: ServerName, failure: Connection.TLSFailure) -> NSAlert {
        let alert = NSAlert()
        switch failure {
        case .identity:
            alert.messageText = "\(Host.tls(host).label) does not accept this Mac's certificate"
            alert.informativeText = "The server has revoked this Mac, or has not activated it yet. Pair again with a new code from the server, or close this window."
            alert.addButton(withTitle: "Pair Again")
            alert.addButton(withTitle: "Close").keyEquivalent = "\u{1b}"
        case .serverCertificate(let reason):
            alert.messageText = "\(host.value)'s certificate is not valid: \(reason)"
            alert.informativeText = "The server presented a certificate that this Mac cannot verify. Fix the certificate on the server, then connect again."
            alert.addButton(withTitle: "Close").keyEquivalent = "\r"
        }
        return alert
    }

    static let restartTitle = "Restart Server"
    static let restartWarning = "Restarting ends all panes on this local ko server. Running commands and agents will stop. The sessions stay: each is stopped after the restart and starts when you select it, with its shells in their directories. Other clients attached to this server will disconnect."

    static func mismatchAlert(host: Host, code: ko_code, server: KoSchema.Version, own: KoSchema.Version, serverDir: String) -> NSAlert {
        let alert = NSAlert()
        let local = host == .local
        let builds = "The server is build \(server.build); this app is build \(own.build)."
        let newer = code == KO_ERR_PROTOCOL_MISMATCH && server.major.map { major in own.major.map { major > $0 } ?? false } == true
        let (instructions, command): (String, String?) = switch host {
        case .local: ("", "ko kill-server --server '\(serverDir.replacingOccurrences(of: "'", with: "'\"'\"'"))'")
        case .remote: ("\n\nOn \(host.label), stop the server with the command below, then run ko server. All panes on that server will end and their programs will stop. The sessions stay and start again when you select them.", "ko kill-server")
        case .tls:
            newer ? ("", nil) : ("\n\nUpdate kow to the release of this Kido.app, then run the command below in the folder that holds the workspace of \(host.label). It installs ko on \(host.label) and restarts its service. All panes on that server will end and their programs will stop. The sessions stay and start again when you select them.", "kow NAME install")
        }
        let protocols = "This app speaks ko protocol \(own.`protocol`). The server speaks \(server.`protocol`)."
        let revisions = "This app runs terminal revision \(own.vt.prefix(9)); the server runs \(server.vt.prefix(9))."
        if local {
            let detail = code == KO_ERR_PROTOCOL_MISMATCH ? protocols : "This app runs terminal revision \(own.vt.prefix(9)). The server runs \(server.vt.prefix(9))."
            alert.messageText = "Restart the local ko server"
            alert.informativeText = "The running server is a different version and must be restarted to upgrade. \(detail) \(builds)"
                + "\n\n" + restartWarning
        } else if newer {
            alert.messageText = "Update Kido.app to connect to \(host.label)"
            alert.informativeText = "The server speaks ko protocol \(server.`protocol`); this app speaks \(own.`protocol`). Update Kido.app on this Mac. \(builds)"
        } else if code == KO_ERR_PROTOCOL_MISMATCH {
            alert.messageText = "Update ko on \(host.label)"
            alert.informativeText = "\(protocols) Update ko on the host, then reconnect. \(builds)"
        } else {
            alert.messageText = "Kido.app and ko on \(host.label) are from different releases"
            alert.informativeText = "\(revisions) Install the ko release of this Kido.app on the host, or update Kido.app. \(builds)"
        }
        alert.informativeText += instructions
        alert.addButton(withTitle: local ? restartTitle : "Reconnect").hasDestructiveAction = local
        alert.addButton(withTitle: "Close").keyEquivalent = "\u{1b}"
        alert.buttons[0].keyEquivalent = ""
        alert.window.defaultButtonCell = alert.buttons[1].cell as? NSButtonCell
        alert.window.initialFirstResponder = alert.buttons[1]
        guard let command else { return alert }
        let escape = AlertEscape()
        escape.button = alert.buttons[1]
        let field = NSTextField(wrappingLabelWithString: command)
        field.isSelectable = true
        field.font = .monospacedSystemFont(ofSize: NSFont.systemFontSize, weight: .regular)
        field.preferredMaxLayoutWidth = 420
        escape.frame = NSRect(x: 0, y: 0, width: 420, height: field.fittingSize.height)
        field.frame = escape.bounds
        field.autoresizingMask = [.width, .height]
        escape.addSubview(field)
        alert.accessoryView = escape
        return alert
    }

    @objc func restartServer() { connection.restartServer() }

    #if KIDO_VISUAL
    func refused(_ message: String) {
        if case .inactive = attachment { attachment = .absent }
        connection.testDirectoryEvent(.failed(code: KO_ERR_REFUSED, message: message), generation: connection.generation)
    }
    #endif

    #if KIDO_VISUAL || KIDO_STRESS
    static let clipboardConsent = ClipboardConsent()
    #else
    static let clipboardConsent = ClipboardConsent(grants: background ? nil : .standard)
    #endif
    static func resetClipboardPermissions(_ owners: [WindowOwner]) {
        clipboardConsent.reset()
        for owner in owners {
            owner.connection.clipboardPermission = [:]
            owner.connection.uploadPermission = .ask
            owner.clipboardPrompt?.pane.finishClipboard(false)
            owner.releaseUploadPrompt()
        }
    }

    private var clipboardPrompt: (pane: PaneView, alert: NSAlert, scope: ClipboardConsent.Capability)?

    func requestClipboard(_ pane: PaneView, _ scope: ClipboardConsent.Capability) {
        if connection.clipboardPermission[scope] == .deny { return pane.finishClipboard(false) }
        if connection.clipboardPermission[scope] == .allow || Self.clipboardConsent.allows(host, scope) { return pane.finishClipboard(true) }
        guard !pane.isHiddenOrHasHiddenAncestor, pane.window?.isVisible == true,
              preparedAlert == nil, sheet == nil,
              Self.clipboardConsent.askingHosts.insert("read " + host.clipboardKey).inserted else { return pane.finishClipboard(false) }
        let alert = NSAlert()
        alert.messageText = scope == .rich
            ? "Allow applications on “\(hostTitle)” to read images, HTML and file lists from your Mac clipboard?"
            : "Allow applications on “\(hostTitle)” to read your Mac clipboard?"
        alert.informativeText = "This also permits applications reached through SSH inside its panes."
        for title in ["Allow for this connection", "Always allow", "Deny"] { alert.addButton(withTitle: title) }
        clipboardPrompt = (pane, alert, scope)
        pane.expireClipboard()
        prepareAlert(alert) { [weak self, weak pane] response in
            guard let self, let pane, clipboardPrompt?.pane === pane, clipboardPrompt?.alert === alert else { return }
            guard pane.clipboardOnTime else { return pane.finishClipboard(false) }
            let granted = response == .alertFirstButtonReturn || response == .alertSecondButtonReturn
            if granted { connection.clipboardPermission[scope] = .allow }
            if response == .alertThirdButtonReturn { connection.clipboardPermission[scope] = .deny }
            if response == .alertSecondButtonReturn { Self.clipboardConsent.allowAlways(host, scope) }
            pane.finishClipboard(granted)
        }
    }

    func releaseClipboard(_ pane: PaneView) {
        guard let prompt = clipboardPrompt, prompt.pane === pane else { return }
        clipboardPrompt = nil
        Self.clipboardConsent.askingHosts.remove("read " + host.clipboardKey)
        cancelClipboardAlert(prompt.alert)
    }

    func writeClipboard(_ contents: [KoClipboardContent]) {
        guard runtime.clipboard.write == .allow, let items = PasteboardMIME.items(contents),
              !items.isEmpty else { return }
        _ = runtime.store(items)
    }

    private var uploadPrompt: NSAlert?
    private var uploads: [String: (pane: PaneView, task: Task<Void, Never>)] = [:]

    func sshTarget(_ pane: PaneView) -> KoSchema.LiveSsh? {
        guard let item = projection.items[pane.pane]?.item, case .live(.ssh(let ssh)) = item.lifecycle else { return nil }
        return ssh
    }

    func upload(_ planned: Result<Upload, Failure>, to pane: PaneView) {
        let plan: Upload
        do { plan = try planned.get() } catch { return notice("Kido did not upload", error.message) }
        if let target = sshTarget(pane) {
            guard admitsUpload() else { return }
            let pid = UInt32(exactly: target.foreground)
            return askUpload(plan, to: target.destination, "The program in this pane runs over ssh on \(target.destination). Nested ssh sessions are not detected.",
                             ["Upload", "Cancel"]) { [weak self, weak pane] response in
                guard let self, response == .alertFirstButtonReturn, let pane else { return }
                transfer(plan, to: pane, ssh: pid)
            }
        }
        if host == .local, pane.runtimeMark == nil, let paths = plan.originals { return insert(paths, into: pane) }
        guard attachment.client != nil else { return notice("Kido did not upload", "\(host.label) is not connected.") }
        guard admitsUpload() else { return }
        if host == .local || connection.uploadPermission == .allow || Self.clipboardConsent.allows(host, .upload) { return transfer(plan, to: pane) }
        if connection.uploadPermission == .deny { return notice("Kido did not upload", "Uploads to “\(host.label)” are denied for this connection.") }
        let destination = host.label
        let detail = if let runtime = pane.runtimeMark?.name {
            "Kido copies them into the runtime \(runtime) on \(destination) and pastes their paths. The runtime keeps them for about 7 days."
        } else {
            "Kido copies them to the ko server on \(destination) and pastes their paths. The server keeps them for about 7 days."
        }
        askUpload(plan, to: host.label, detail,
                  ["Allow for this connection", "Always allow", "Deny"]) { [weak self, weak pane] response in
            guard let self else { return }
            if response == .alertSecondButtonReturn { Self.clipboardConsent.allowAlways(host, .upload) }
            connection.uploadPermission = response == .alertFirstButtonReturn || response == .alertSecondButtonReturn ? .allow : .deny
            guard connection.uploadPermission == .allow, let pane else { return }
            transfer(plan, to: pane)
        }
    }

    private func askUpload(_ plan: Upload, to label: String, _ detail: String, _ buttons: [String], then answered: @escaping (NSApplication.ModalResponse) -> Void) {
        guard window.isVisible, preparedAlert == nil, sheet == nil,
              Self.clipboardConsent.askingHosts.insert("upload " + host.clipboardKey).inserted else {
            return note("\(host.label): upload refused while another prompt is open")
        }
        let alert = NSAlert()
        let files = plan.sources.count == 1 ? "1 file" : "\(plan.sources.count) files"
        alert.messageText = "Upload \(files) (\(String(format: "%.1f", Double(plan.size) / 1_048_576)) MiB) to “\(label)”?"
        alert.informativeText = detail
        for title in buttons { alert.addButton(withTitle: title) }
        uploadPrompt = alert
        let generation = generation
        prepareAlert(alert) { [weak self] response in
            guard let self, uploadPrompt === alert else { return }
            releaseUploadPrompt()
            if accepts(generation) { answered(response) }
        }
    }

    func uploadImage(_ raw: Data?, to pane: PaneView) {
        prepareUpload(to: pane) { _ throws(Failure) in try await Upload(image: raw) }
    }

    func uploadPromises(_ receivers: [NSFilePromiseReceiver], to pane: PaneView) {
        prepareUpload(to: pane) { id throws(Failure) in try await Upload.promised(receivers, id: id) }
    }

    private func prepareUpload(to pane: PaneView, _ prepare: @escaping @MainActor (String) async throws(Failure) -> Upload) {
        guard !pane.disposed, pane.acceptingInput, admitsUpload() else { return }
        let id = UUID().uuidString.lowercased(), generation = generation
        uploads[id] = (pane, Task { [weak self] in
            #if KIDO_VISUAL
            defer { WindowOwner.visualPreparedUploads += 1 }
            #endif
            let planned: Result<Upload, Failure>
            do throws(Failure) { planned = .success(try await prepare(id)) } catch { planned = .failure(error) }
            guard let self, accepts(generation), uploads.removeValue(forKey: id) != nil, !pane.disposed, pane.acceptingInput else { return }
            upload(planned, to: pane)
        })
    }

    private func admitsUpload() -> Bool {
        guard uploads.count >= 2 else { return true }
        notice("Kido did not upload", "An upload is running. Wait for it to finish, or press Escape in its pane to cancel it.")
        return false
    }

    private func releaseUploadPrompt() {
        guard let alert = uploadPrompt else { return }
        uploadPrompt = nil
        Self.clipboardConsent.askingHosts.remove("upload " + host.clipboardKey)
        cancelClipboardAlert(alert)
    }

    private func transfer(_ plan: Upload, to pane: PaneView, ssh: UInt32? = nil) {
        guard let client = attachment.client else { return notice("Kido did not upload", "\(host.label) is not connected.") }
        let id = UUID().uuidString.lowercased(), generation = generation, runtime = pane.runtimeMark?.name
        uploads[id] = (pane, Task { [weak self] in
            let result: Result<[String], Error>
            do { result = .success(try await plan.upload(client, pane: pane.pane, ssh: ssh)) }
            catch { result = .failure(error) }
            guard let self, accepts(generation), uploads.removeValue(forKey: id) != nil, !Task.isCancelled else { return }
            switch result {
            case .success(let paths): insert(paths, into: pane)
            case .failure(let error):
                let message: String
                switch error {
                case let error as KoError where error.code == KO_ERR_REFUSED:
                    let label = runtime.map { "The runtime \($0) on \(host.label)" } ?? host.label
                    message = "\(label) refused the upload: \(error.detail)"
                case let error as KoError: message = error.detail.isEmpty ? error.description : error.detail
                case let error as Failure: message = error.message
                default: message = error.localizedDescription
                }
                notice("Kido did not upload", message)
            }
        })
    }

    func uploading(_ pane: PaneView) -> Bool { uploads.values.contains { $0.pane === pane } }

    func cancelUploads(_ pane: PaneView) -> Bool {
        let running = uploads.filter { $0.value.pane === pane }
        running.forEach { uploads[$0.key] = nil; $0.value.task.cancel() }
        Upload.cancelPromises(Array(running.keys))
        return !running.isEmpty
    }

    private func insert(_ paths: [String], into pane: PaneView) {
        guard let text = Upload.text(paths) else {
            return notice("Kido did not paste the path", "A path contains control characters. The files are in \(paths.first.map { ($0 as NSString).deletingLastPathComponent } ?? "").")
        }
        guard !pane.disposed, pane.acceptingInput else { return notice("The pane closed before the upload finished", text) }
        guard pane.copyMode == nil else { return notice("Kido did not paste the path", text) }
        pane.paste(text)
    }

    func notice(_ title: String, _ detail: String) {
        note("\(host.label): \(title): \(detail)")
        guard alive else { return }
        notices.show(title, detail)
    }

    func cancelClipboardAlert(_ alert: NSAlert) {
        guard let pending = preparedAlert, pending.alert === alert else { return }
        preparedAlert = nil
        if pending.host.attachedSheet === alert.window { pending.host.endSheet(alert.window, returnCode: .abort) }
    }

    func prepareAlert(_ alert: NSAlert, on host: FloatWindow? = nil, respond: @escaping (NSApplication.ModalResponse) -> Void) {
        preparedAlert = (alert, host ?? window as NSWindow, respond)
        banner.isHidden = true
        presentAlert()
    }

    func floatClosing(_ host: FloatWindow) {
        if preparedAlert?.host === host { respondToAlert(.abort) }
    }

    private func presentAlert() {
        guard alive else { note("alert dropped: owner closed"); return }
        guard let preparedAlert else { return }
        guard preparedAlert.host.isVisible else { note("alert deferred: host not visible"); return }
        guard self.sheet == nil else { note("alert deferred: sheet attached"); return }
        let alert = preparedAlert.alert, host = preparedAlert.host
        alert.beginSheetModal(for: host) { [weak self, weak alert] response in
            guard let self else { note("alert dropped: owner released"); return }
            guard self.preparedAlert?.alert === alert else { note("alert dropped: alert changed"); return }
            respondToAlert(response)
        }
        (host as? OwnerWindow)?.focusChanged(nil, nil)
    }

    func respondToAlert(_ response: NSApplication.ModalResponse) {
        guard let pending = preparedAlert else { return }
        preparedAlert = nil
        if pending.host.attachedSheet === pending.alert.window { pending.host.endSheet(pending.alert.window, returnCode: response) }
        (pending.host as? OwnerWindow)?.focusChanged(nil, nil)
        pending.respond(response)
    }

    func bundleChanged(_ error: Failure) {
        guard alive else { return }
        connection.bundleChanged(error)
    }

    private func dial(_ endpoint: KoEndpoint, cause: DialCause) {
        let address = switch endpoint { case .unix(let path): path; case .tls(let host, _, _): host }
        let generation = generation
        do throws(Failure) { try tools.validate() } catch { return bundleChanged(error) }
        note("dialing \(address) (\(cause.label.replacingOccurrences(of: "\n", with: "; "))) [owner \(ownerID)]")
        let view = makeSessionView()
        do {
            let selection: KoKeptSession?
            switch initialSelection {
            case .requested(let target), .restoring(let target):
                let space = connection.model.flatMap { $0.instance == target.instance.description ? $0.idSpace : nil }
                    ?? histories[host]?.idSpace
                selection = space.map { .init(idSpace: $0, session: target.session) }
            default: selection = keptSession
            }
            if let selection, selection.idSpace == connection.model?.idSpace,
               case .closed(let closed) = connection.model?.layout.layout.sessionEntry(selection.session) {
                openingSessions.greeting(session: closed.id, name: closed.name)
            }
            let hello = KoHello(device: Foundation.Host.current().localizedName, remote: host != .local, viewport: KoSize(cols: 80, rows: 24, cell: nil), webview: runtime.values.webview.enabled ? .inspect : .none, selection: selection, seen: histories[host]?.seen)
            let client = try KoClient.connect(endpoint: endpoint, hello: hello, fetches: host.imageFetches) { [weak self] event in
                guard let self, accepts(generation) else { return }
                handle(event)
            }
            attachment = .awaiting(client)
            reportedFocus = nil
            view.client = client
            makeEditor { try client.edit($0) }
            observed = nil
            if session == nil { session = view }
            resetInitialSelection()
            let timeout = DispatchWorkItem { [weak self] in
                guard let self, accepts(generation) else { return }
                failed("The ko server did not welcome the app within \(Int(Self.welcomeTimeout)) seconds")
            }
            initial = timeout
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.welcomeTimeout, execute: timeout)
        } catch {
            note("could not connect to \(address): \(error)")
            attachment = .absent
            down("Kido could not reach \(hostTitle)", "\(error)", button: host == .local ? "Start" : "Reconnect")
        }
    }

    private func makeSessionView() -> SessionView {
        let generation = generation
        let view = SessionView(runtime: runtime)
        view.hostFocusChanged = hostFocusChanged
        view.people = { [weak self] in self?.projection.items[$0]?.item.people ?? [] }
        view.ownsFloats = { [weak self] in
            guard let self else { return false }
            return floatOwner === self
        }
        view.outageBannerVisible = { [weak self] in self?.banner.isHidden == false }
        view.floatDropView = { [weak self] point, pane in self?.floatDropView(at: point, pane: pane) }
        view.dockFloat = { [weak self] edit, destination, pressed in
            guard let self else { return }
            let shown = pressed ?? shownWindow
            editor?.submit(edit) { [weak self, weak destination] result in
                guard case .success(let edited) = result else {
                    if case .failure(let error) = result { self?.notice(edit.failureTitle, failureText(error)) }
                    if let pressed, pressed != self?.shownWindow { self?.showWindow(pressed, keepingFocus: true) }
                    return
                }
                guard let pane = edit.movedPane else { return }
                guard let receiver = destination?.window?.delegate as? WindowOwner else { return }
                if let self, receiver !== self, let shown, edited.snapshot.layout.window(shown)?.panes.contains(pane) != true,
                   let source = edited.snapshot.layout.window(shown), let client = attachment.client {
                    do { _ = try client.select(KO_SELECT_PANE, source.focus) }
                    catch { notice("Could not select the pane", failureText(error)) }
                    showWindow(shown, keepingFocus: pressed != nil)
                }
                guard let location = edited.snapshot.layout.locate(pane), case .tiled(let window) = location.place else { return }
                let cause: VisitCause = receiver !== self || shown != window.id ? .user : .automatic
                // Before the visit: a window that becomes key supersedes it, and an old first responder selects its pane.
                receiver.window.makeFirstResponder(nil)
                receiver.window.makeKeyAndOrderFront(nil)
                receiver.perform(.relayout(.init(session: location.session.id, window: window.id, pane: pane)), cause: cause)
            }
        }
        view.host = host
        view.onURL = { [weak self] in self?.openLink($0) }
        view.surface = { [weak self] in self?.koModel?.pane($0)?.surface }
        view.pageMoved = { [weak self] in self?.pageMoved() }
        view.recordSelected = { [weak self] pane, record in
            guard let self, accepts(generation), let instance = snapshot?.serverInstance else { return }
            connection.want(record, instance: instance, pane: pane)
        }
        view.recordChanged = { [weak self] in
            guard let self, accepts(generation) else { return }
            sidebar.list.shownRecordsChanged()
        }
        view.wantedRecord = { [weak self] pane in
            guard let self, accepts(generation), let instance = snapshot?.serverInstance else { return nil }
            return connection.wanted(instance: instance, pane: pane)
        }
        view.recordPick = { [weak self] pane in
            guard let self, accepts(generation), let instance = snapshot?.serverInstance,
                  let pick = pendingRecordPick, pick.key == .init(instance: instance, pane: pane) else { return nil }
            return .init(id: pick.id, record: pick.record) { [weak self] in
                guard let self, pendingRecordPick?.id == pick.id else { return }
                pendingRecordPick = nil
                guard case .waiting(let target)? = transition?.stage, target.pick.id == pick.id else { return }
                presentRecord(target)
            }
        }
        view.paneTitle = { [weak self] in self?.koModel?.pane($0)?.label ?? "" }
        if let client = attachment.client { view.client = client }
        view.sidebarFocused = { [weak sidebar] in sidebar?.list.containsFocus == true }
        view.paneDrop = { [weak self] point, source, arrived, offer, motion in
            guard let self else { return .refuses }
            let screen = window.convertPoint(toScreen: point)
            let dragged = movingFloat?.movingFloatHost
            if dragged?.frame.contains(screen) == true { return .panes }
            let front = NSApp.orderedWindows.first { native in
                if let float = native as? FloatWindow {
                    return float !== dragged && float.isVisible && float.alphaValue > 0 && !float.content.isHidden
                        && float.frame.contains(screen)
                }
                return Self.nativeOwner(native, at: screen) != nil
            }
            // A Dock button drag drops on the Kido window in front, so this window's rows under it take nothing.
            if dragged != nil, let front, front !== window, Self.nativeOwner(front, at: screen) != nil { return .panes }
            let hit = sidebar.paneDrop(at: point, source: source, arrived: arrived, newWindow: offer)
            switch hit.place {
            case .newWindow, .scrolling: break
            case .rows, .panes, .refuses: return hit.place
            }
            guard front === window else { return .refuses }
            return motion == .step ? hit.step?() ?? hit.place : hit.place
        }
        sidebar.list.shownWindow = { [weak self] in self?.shownWindow }
        sidebar.list.zoomed = { [weak self] in self?.koModel?.layout.layout.window($0)?.effectiveZoom != nil }
        view.paneDragMarks = { [weak sidebar] in sidebar?.list.paneDrag = $0 }
        view.paneDragOffer = { [weak self] pane, content in
            let location = self?.koModel?.layout.layout.locate(pane)
            let allowed = Set(location?.session.windows.filter { $0.effectiveZoom == nil }.map(\.id) ?? [])
            var offer = PaneDragOffer(pane: pane, allowed: allowed)
            guard let self, accepts(generation), welcomed, retryingLoss == nil,
                  window.isVisible, !window.isMiniaturized, !sidebar.isCollapsed, let instance = snapshot?.serverInstance,
                  let location, projection.placements[pane]?.session == location.session.id else { return offer }
            let source: WindowID?
            switch (location.place, content) {
            case (.tiled(let window), .window(let original)) where window.id == original && window.canBreakPane(pane): source = original
            case (.float, .floats(let original)) where location.session.id == original: source = nil
            default: return offer
            }
            let mark = PaneDragMarks.NewWindow(scope: .init(place: connection.id, instance: instance, session: location.session.id), sessionName: location.session.name)
            offer.newWindow = .init(mark: mark, edit: PaneMove.newWindow(session: location.session.id, source: source).edit(pane))
            return offer
        }
        view.floatMoveEnded = { [weak self] host in
            guard let self, host.isKeyWindow else { return }
            sidebar.dismissFloating()
        }
        view.rowTitle = { [weak self] in self?.projection.items[$0]?.item.rowTitle ?? $0.description }
        view.springLoadWindow = { [weak self] in self?.showWindow($0, keepingFocus: $1) }
        view.reorder = reorder
        view.edit = { [weak self] edit, key in self?.editor?.submit(edit, key: key) }
        view.editSelecting = { [weak self] in self?.submitSelecting($0) }
        view.floatState = { [weak self] in self?.floatState($0) }
        view.canDrag = { [weak self] pane in
            guard let location = self?.koModel?.layout.layout.locate(pane) else { return false }
            return switch location.place {
            case .tiled(let window): location.session.canDrag(pane, in: window)
            case .float: true
            }
        }
        view.zoomed = { [weak self] window in self?.koModel?.layout.layout.window(window)?.effectiveZoom != nil }
        view.canZoom = { [weak self] pane in
            guard case .tiled(let window)? = self?.koModel?.layout.layout.locate(pane)?.place else { return false }
            return window.canZoom(pane)
        }
        view.editing = { [weak self] in self?.editor?.holding == true }
        view.selectPane = { [weak self] pane in
            guard let self, accepts(generation), attachment.client != nil, koModel?.selection.pane != pane else { return }
            if let position = projection.placements[pane] {
                perform(.jump(position))
            } else {
                jumpWhenPlaced(pane)
            }
        }
        view.paneCommand = { [weak self] command, pane in
            guard let self, accepts(generation) else { return }
            paneCommand(command, pane)
        }
        view.sizeClient = { [weak self] viewport, windows in
            guard let self, accepts(generation), let client = attachment.client else { return false }
            do { try client.size(viewport: viewport, windows: windows); return true }
            catch { return false }
        }
        view.canPrompt = { [weak self] in self?.canPrompt == true }
        view.onPrompt = { [weak self] pane, quote, preselect in
            guard let self else { return }
            (NSApp.delegate as? AppDelegate)?.openPrompt(owner: self, pane: pane, quote: quote, preselect: preselect)
        }
        view.onPaneChange = { [weak self] in
            guard let self, accepts(generation) else { return }
            updateTabs()
            if focusTarget != nil { focusSelected() }
        }
        view.frame = sidebar.content.bounds
        view.autoresizingMask = [.width, .height]
        return view
    }

    private func failed(_ message: String) {
        guard alive else { return }
        invalidate(keepingSnapshot: snapshot != nil)
        attachment = .absent
        down("Kido could not reach \(host.label)", message, button: "Start")
    }

    private func handle(_ event: KoEvent) {
        guard attachment.client != nil, connectionGeneration != nil else { return }
        switch event {
        case .welcome(let id, let fresh):
            #if KIDO_VISUAL
            testClientID = id
            #endif
            navigationPhase = .idle
            session?.resetSizeReport()
            session?.resetPageReport()
            stoppingRuntimes = []
            updateRuntimeSection()
            note("client \(id) joined \(fresh ? "fresh" : "resume") host=\(host.label) owner=\(ownerID)")
            initial?.cancel()
            initial = nil
            layoutSeen = .none
            if fresh {
                sidebar.list.resetCaptions()
                resetInitialSelection()
                // The new server's revisions start again, so an edit held for the old one never settles.
                if let editor { makeEditor(editor.perform) }
                reorder.state.reset()
                if welcomed { resetSession() }
            }
            if let client = attachment.client { attachment = .welcomed(client, checkedPreference: false) }
            histories[host]?.seen = nil
            markAttach("welcome")
            ready()
            observed = nil
            if !fresh {
                session?.retryImages()
                observeSeen()
            }
        case .layout:
            receiveSoon()
        case .model:
            receiveSoon()
        case .selected(let request, let session, let window, let pane, let error):
            if case .leaving(let expected, let old)? = transition?.stage, request == expected { transition?.stage = .selecting(old) }
            if request == nil, error != nil {
                initialSelection = .complete
                layoutSeen = .empty
            }
            if let name = openingSessions.selected(request: request, session: session, failed: error != nil) {
                let message = error?.message ?? ""
                let body: String
                if message.isEmpty { body = host == .local ? Self.openingFailureBody : "The reason is in the log of the server on \(host.label)." }
                else { body = message.hasSuffix(".") ? message : message + "." }
                notice("Kido did not start \(name)", body)
                switch initialSelection {
                case .awaiting(_, let expected), .awaitingRestore(_, let expected):
                    if expected == request { initialSelection = .complete }
                default: break
                }
            }
            switch initialSelection {
            case .awaiting(let target, let expected):
                if request == expected {
                    if error == nil, target.matches(.init(pane: pane, session: session, window: window)) { initialSelection = .selected(target, .user) }
                    else if transition != nil { initialSelection = .complete }
                }
            case .awaitingRestore(let target, let expected):
                if request == expected, target.matches(.init(pane: pane, session: session, window: window)) { initialSelection = .selected(target, .automatic) }
            default: break
            }
            #if KIDO_VISUAL
            testSelectedEvents += 1
            testSelectedRequest = request
            #endif
            note("selection received session=\(session?.description ?? "none") window=\(window?.description ?? "none") pane=\(pane?.description ?? "none") owner=\(ownerID)")
            receiveSoon()
            guard let request, navigationPhase.request == request else { return }
            if !navigationPhase.isIdle, let client = attachment.client {
                receiving = false
                receive(client)
            }
            guard navigationPhase.request == request else { return }
            let wait: SelectionWait
            switch navigationPhase {
            case .idle: return
            case .selecting(let expected, let pending):
                guard pane == expected else { return }
                wait = pending
            case .waiting(let pending): wait = pending
            }
            navigationPhase = .idle
            if let direction = wait.directions.first, let client = attachment.client {
                var following = wait
                following.directions.removeFirst()
                do {
                    if try beginWindowSwitch(direction, from: window, waiting: following, client: client) { return }
                } catch {
                    navigationPhase = .idle
                    notice("Could not select the window", String(describing: error))
                    return
                }
            }
            switch wait.cause {
            case .user, .relocated:
                if let position = pane.flatMap({ projection.placements[$0] }) {
                    if case .relocated(let source) = wait.cause,
                       let window = koModel?.layout.layout.openSessions.first(where: { $0.id == source.session })?.windows.first(where: { $0.id == source.window }) {
                        let focus = window.panes.contains(source.pane) ? source.pane : window.focus
                        history.push(.init(session: source.session, window: window.id, pane: focus))
                    }
                    history.push(position)
                }
            case .history(let step, let target): history.go(step, to: target)
            case .automatic: break
            }
            if let session, let window, wait.focus == .pane, !(sidebar.isFloating && pane != nil && pane == movingFloat?.movingFloat) {
                focusTarget = pane.map { .pane(.init(session: session, window: window, pane: $0)) } ?? .window(session, window)
                sidebar.list.leave()
            }
        case .pageAsk(let ask):
            if let client = attachment.client { session?.answer(ask, client: client) }
        case .failed(let code, let message):
            note("client lost host=\(host.label) owner=\(ownerID) code=\(code.rawValue): \(message)")
            openingSessions.disconnected()
            let before: KoModel?
            if let current = try? attachment.client?.model(), current.selection.session != nil { before = current }
            else { before = koModel }
            if let before, let session = before.selection.session, let entry = before.layout.layout.sessionEntry(session) {
                openingSessions.greeting(session: session, name: entry.name)
            }
            navigationPhase = .idle
            guard let client = attachment.client else { return }
            let detail = code == KO_ERR_NO_SERVER ? "The connection to \(hostTitle) is down." : message
            switch (connection.state, Connection.ClientFailure(code: code, detail: message)) {
            case (.up, .retrying), (.connecting(.directory), .retrying), (.down(_, .retrying), .retrying):
                attachment = .retrying(client, detail: detail)
                refreshSidebar()
                updateReconnectBanner()
            default:
                attachment = .failed(client)
                down("Disconnected from \(hostTitle)", detail, button: host == .local ? "Start" : "Reconnect")
            }
        case .mismatch:
            down("Disconnected from \(hostTitle)", "The server version does not match this app.", button: "Reconnect")
        case .clipboardWrite(_, let contents):
            writeClipboard(contents)
        case .clipboardRead(let read):
            guard let pane = session?.pane(read.pane) else {
                if let client = attachment.client { client.answerClipboard(id: read.id, contents: nil) }
                return
            }
            pane.receiveClipboardRead(read)
        case .programFailed, .viewRestored, .viewClosed, .viewLink:
            break
        }
    }

    private func makeEditor(_ perform: @escaping @Sendable (KoSchema.Edit) throws -> KoSchema.Edited) {
        #if KIDO_VISUAL || KIDO_STRESS
        let editor = LayoutEditor(perform: testPerform ?? perform)
        #else
        let editor = LayoutEditor(perform: perform)
        #endif
        editor.onFailure = { [weak self] edit, text in self?.notice(edit.failureTitle, text) }
        editor.onSettled = { [weak self] in
            self?.session?.editsSettled()
            self?.settleOrder { $0.settled(); return nil }
        }
        self.editor = editor
    }

    private func resetSession() {
        uncoverRecord(focus: false)
        let view = makeSessionView()
        session?.close()
        session = view
        received = Received()
        refreshSidebar()
        present(view)
    }

    private func receiveSoon() {
        guard !receiving else { return }
        receiving = true
        let generation = generation
        DispatchQueue.main.async { [weak self] in
            guard let self, accepts(generation), receiving else { return }
            receiving = false
            guard let client = attachment.client else { return }
            receive(client)
        }
    }

    private func receive(_ client: KoClient) {
        let ko: KoModel
        do { ko = try client.model() } catch {
            return note("unreadable model: \(error)")
        }
        if case .complete = initialSelection, case .session = layoutSeen,
           snapshot?.serverInstance == ServerInstance(ko.instance),
           let shown = model.session, ko.layout.layout.session(shown) == nil,
           !isOnlyWindow() {
            return window.close()
        }
        let idSpace = ko.idSpace
        if welcomed { _ = openingSessions.selected(request: nil, session: ko.selection.session) }
        if !histories[host, default: History()].join(idSpace) {
            switch initialSelection {
            case .requested(let target) where target.instance == ServerInstance(ko.instance): break
            default: initialSelection = .automatic
            }
        }
        if case .welcomed(let client, false) = attachment {
            if let keptSession, keptSession.idSpace != idSpace { self.keptSession = nil }
            attachment = .welcomed(client, checkedPreference: true)
        }
        var completedInitial: (target: InitialTarget, cause: VisitCause)?
        switch initialSelection {
        case .awaiting(let target, _), .awaitingRestore(let target, _):
            if case .session = target.intent, !ko.layout.layout.closedSessions.contains(target.session),
               let pane = histories[host]?.sessionPanes[target.session], ko.layout.layout.locate(pane)?.session.id != target.session {
                initialSelection = if case .awaitingRestore = initialSelection { .restoring(target) } else { .requested(target) }
            }
        default: break
        }
        switch initialSelection {
        case .requested(let target), .awaiting(let target, _), .selected(let target, _):
            if ServerInstance(ko.instance) != target.instance || ko.layout.layout.sessionEntry(target.session) == nil {
                if let first = ko.layout.layout.openSessions.first {
                    let fallback = InitialTarget(instance: ServerInstance(ko.instance), session: first.id)
                    if let existing = initialDestination(fallback) {
                        existing.reveal()
                        existing.notice("The session is no longer available", "This window shows the first available session.")
                        close()
                        return
                    }
                    initialSelection = .requested(fallback)
                } else { initialSelection = .automatic }
                notice("The session is no longer available", "This window will use the first available session.")
            } else if case .pane(let position, _, _) = target.intent, ko.layout.layout.locate(position.pane)?.session.id != target.session {
                notice("The pane is no longer available", "This window shows the session.")
                initialSelection = .requested(.init(instance: target.instance, session: target.session))
            }
        case .restoring(var target), .awaitingRestore(var target, _):
            if ServerInstance(ko.instance) != target.instance, ko.layout.layout.sessionEntry(target.session) != nil {
                target.instance = ServerInstance(ko.instance)
                initialSelection = .restoring(target)
            }
            if ko.layout.layout.sessionEntry(target.session) == nil {
                if let fallback = ko.layout.layout.openSessions.first?.id ?? ko.layout.layout.sessions.first?.id {
                    initialSelection = .restoring(.init(instance: ServerInstance(ko.instance), session: fallback))
                } else { initialSelection = .automatic }
            } else if case .pane(let position, _, _) = target.intent, ko.layout.layout.locate(position.pane)?.session.id != target.session {
                notice("The pane is no longer available", "This window shows the session.")
                initialSelection = .restoring(.init(instance: target.instance, session: target.session))
            }
        case .automatic, .create, .creating, .complete: break
        }
        switch initialSelection {
        case .create:
            initialSelection = .creating
            let name = newSessionName(ko)
            let generation = generation
            editor?.submit(ko.newSession(name)) { [weak self] result in
                guard let self, accepts(generation) else { return }
                switch result {
                case .success(let edited):
                    guard case .session(let created)? = edited.target else { return }
                    initialSelection = .requested(.init(instance: ServerInstance(ko.instance), session: created.session))
                    receiveSoon()
                case .failure(let error): failed("Could not create a session: \(error)")
                }
            }
            return
        case .creating: return
        case .requested(let target), .restoring(let target):
            if case .capturing? = transition?.stage { break }
            let cause: VisitCause = if case .restoring = initialSelection { .automatic } else { .user }
            if ko.layout.layout.sessions.isEmpty { break }
            let pane: PaneID?
            switch target.intent {
            case .session:
                pane = histories[host]?.sessionPanes[target.session].flatMap { ko.layout.layout.locate($0)?.session.id == target.session ? $0 : nil }
            case .newWindow: pane = nil
            case .pane(let position, _, _): pane = position.pane
            }
            if case .session = target.intent, target.matches(ko.selection), pane == nil || pane == ko.selection.pane {
                completedInitial = (target, cause)
                initialSelection = .complete
                break
            }
            let restoring: Bool = if case .restoring = initialSelection { true } else { false }
            let request: UInt64
            do {
                if let pane {
                    if case .tiled(let window)? = ko.layout.layout.locate(pane)?.place, let zoom = window.effectiveZoom, zoom != pane { editor?.submit(.zoom(.init(pane: nil, window: window.id))) }
                    request = try client.select(KO_SELECT_PANE, pane)
                } else { request = try selectSession(target.session, client: client, model: ko) }
            } catch { return failed("Could not select the requested session: \(error)") }
            initialSelection = restoring ? .awaitingRestore(target, request: request) : .awaiting(target, request: request)
            return
        case .awaiting, .awaitingRestore: return
        case .selected(let target, let cause):
            guard target.matches(ko.selection) else { return }
            completedInitial = (target, cause)
            initialSelection = .complete
        case .automatic:
            if ko.selection.session == nil, let first = ko.layout.layout.openSessions.first {
                if let existing = initialDestination(.init(instance: ServerInstance(ko.instance), session: first.id)) {
                    existing.reveal()
                    close()
                    return
                }
                do { initialSelection = .awaiting(.init(instance: ServerInstance(ko.instance), session: first.id), request: try client.select(KO_SELECT_SESSION, first.id)) }
                catch { return failed("Could not select the first session: \(error)") }
                return
            }
            if ko.selection.session != nil { initialSelection = .complete }
        case .complete: break
        }
        attachingTitle = nil
        let marks = ko.runtimeMarks
        let snapshot = Snapshot(model: ko, marks: marks)
        let previous = self.snapshot
        let previouslyAttended = Set(attendedPanes)
        defer { if previouslyAttended != Set(attendedPanes) { Notifier.shared.update(host: host) } }
        let projection = PaneProjection(snapshot)
        let model = SessionModel(ko).navigation(snapshot).model
        let previousMoved = previous.map { projection.placements[$0.client.pane] != $0.client } ?? false
        let interrupted = switch navigationPhase {
        case .idle: false
        case .selecting(let pane, _): projection.placements[pane] == nil
        case .waiting: previousMoved
        }
        if interrupted { navigationPhase = .idle }
        if displayedInstance != snapshot?.serverInstance { presented = nil }
        received = Received(ko: ko, model: model, snapshot: snapshot, projection: projection)
        if let snapshot, snapshot.client.session != previous?.client.session || previous?.serverInstance != snapshot.serverInstance {
            keptSession = .init(idSpace: idSpace, session: snapshot.client.session)
        }
        if let session = ko.selection.session, let pane = ko.selection.pane { histories[host]?.sessionPanes[session] = pane }
        history.prune(closed: ko.layout.layout.closedSessions) { projection.placements[$0] }
        defer { editor?.layoutChanged(revision: ko.layout.revision) }
        // A record's pick selects initially, which the rest of this adoption would undo.
        var recordJump: (position: Snapshot.Position, record: ShownRecord)?
        defer { if let recordJump { jump(to: recordJump.position, record: recordJump.record) } }
        if let wanted = pendingJump {
            if wanted.deadline < Date() { pendingJump = nil }
            else if let position = projection.placements[wanted.pane] {
                pendingJump = nil
                if let record = wanted.record { recordJump = (position, record) }
                else { jump(to: position, record: nil, selectionAlreadyRequested: true) }
            }
        }
        guard welcomed else { return }
        if ko.layout.layout.openSessions.isEmpty {
            switch layoutSeen {
            case .none:
                layoutSeen = .empty
                pendingNewSession = false
                ensureSession()
            case .empty: break
            case .session: return window.close()
            }
        } else {
            layoutSeen = .session
            if pendingNewSession {
                pendingNewSession = false
                newSession()
            }
        }
        if let pick = pendingRecordPick, pick.key.instance.description != ko.instance || ko.pane(pick.key.pane) == nil {
            pendingRecordPick = nil
        }
        if let target = completedInitial?.target, case .pane(let position, let record?, _) = target.intent {
            pendingRecordPick = .init(key: .init(instance: target.instance, pane: position.pane), record: record.id)
            if let page = session?.webview(position.pane), let pick = page.pane?.recordPick(), let held = pendingRecordPick {
                if let transition, case .tiled? = ko.layout.layout.locate(position.pane)?.place {
                    if let old = transition.target, old.page !== page { retireRecordPage(old) }
                    let target = RecordTransition.Target(page: page, pick: held)
                    transition.stage = .waiting(target)
                    page.interruptedPick = { [weak self, weak target] in
                        DispatchQueue.main.async { [weak self, weak target] in
                            guard let self, let target, let transition = self.transition else { return }
                            switch transition.stage {
                            case .waiting, .presenting: replaceRecordPage(target)
                            case .capturing, .selecting, .leaving: break
                            }
                        }
                    }
                }
                if transition?.target?.page !== page || page.finished && page.canPresentPick { page.applyRecordPick(pick) }
            }
        }
        session?.updateWebview()
        let selectedSession: Bool = if case .session = completedInitial?.target.intent { true } else { false }
        if session?.springLoading != true, let selected = ko.selection.pane, case .tiled(let window)? = ko.layout.layout.locate(selected)?.place {
            shownWindow = window.id
        } else if selectedSession || shownWindow == nil { shownWindow = ko.current?.window.id }
        if shownWindow.flatMap({ ko.layout.layout.window($0) }) == nil { shownWindow = model.window ?? ko.layout.layout.windows.first?.id }
        if session?.client !== client || previous?.serverInstance != snapshot?.serverInstance {
            let old = session
            let view = makeSessionView()
            view.frame = sidebar.content.bounds
            sidebar.content.addSubview(view, positioned: .below, relativeTo: banner)
            view.update(ko.layout.layout.openSessions, shown: self.model.window, selected: ko.selection.pane, marks: marks)
            if previous?.serverInstance == snapshot?.serverInstance, let old { view.adoptFloats(from: old) }
            old?.close()
            session = view
        }
        reconcileFloats()
        session?.update(ko.layout.layout.openSessions, shown: self.model.window, selected: ko.selection.pane, marks: marks)
        defer {
            if let transition {
                switch transition.stage {
                case .selecting(let old):
                    if case .complete = initialSelection {
                        if let old, old.page.window === window, !old.page.isHiddenOrHasHiddenAncestor {
                            replaceRecordPage(old)
                        } else {
                            if let old { retireRecordPage(old) }
                            uncoverRecord(focus: true)
                        }
                    }
                case .waiting(let target), .presenting(let target):
                    if target.page.window !== window || target.page.isHiddenOrHasHiddenAncestor {
                        retireRecordPage(target)
                        uncoverRecord(focus: false)
                    } else if session?.activePane?.webviewView !== target.page || !target.page.finished || !target.page.canPresentPick {
                        replaceRecordPage(target)
                    }
                case .capturing, .leaving: break
                }
            }
        }
        guard let snapshot else {
            if let session { present(session) } else { updateTabs() }
            menuChanged()
            return
        }
        for pane in session?.retainedPanes ?? [] { pane.webviewView?.modelChanged(rooted: ko.pane(pane.pane)?.rootRecord != nil) }
        adopt(snapshot)
        if let completedInitial {
            if completedInitial.cause == .user { history.push(snapshot.client) }
            switch completedInitial.target.intent {
            case .session(let focus):
                if focus == .pane { focusSelected() }
                else if focus == .sidebar { sidebar.list.focus() }
            case .pane(let position, _, let focus):
                if focus == .pane {
                    if let current = projection.placements[position.pane] { focusTarget = .pane(current) }
                    sidebar.list.leave()
                } else if focus == .sidebar { sidebar.list.focus() }
            case .newWindow(let program): newWindow(in: completedInitial.target.session, from: ko.selection.pane, running: program)
            }
        }
        #if KIDO_STRESS
        stressModelReceived?()
        #endif
    }

    func pageLocation(_ pane: PaneID) -> String? { session?.pane(pane)?.webviewView?.location }

    func pageSelection(_ pane: PaneID) -> ShownRecord? { session?.pane(pane)?.webviewView?.selectedRecord }

    func shownRecords(_ target: SessionMenuRow.Target) -> [PaneID: ShownRecord] {
        guard target.place == connection.id, target.instance == snapshot?.serverInstance else { return [:] }
        var shown = Dictionary(uniqueKeysWithValues: (session?.retainedPanes ?? []).compactMap { pane in
            pane.webviewView?.selectedRecord.map { (pane.pane, $0) }
        })
        if let (position, record) = previewPick, shown[position.pane]?.id != record.id {
            shown[position.pane] = record
        }
        // A pick of the selection's id keeps the page's fields.
        if let pick = pendingRecordPick, pick.key.instance == target.instance, shown[pick.key.pane]?.id != pick.record {
            shown[pick.key.pane] = ShownRecord(id: pick.record)
        }
        return shown
    }

    private func adopt(_ snapshot: Snapshot) {
        markAttach("first-layout")
        reorder.state.observe(snapshot)
        let projected = reorder.state.project(snapshot)
        updateRuntimeSection()
        if let session { present(session, projected: projected) } else { updateTabs(projected) }
        menuChanged()
        snapshotReceived()
    }

    #if KIDO_VISUAL || KIDO_STRESS
    var stressState: (SessionModel, SessionModel, SessionView?, Snapshot?) { (model, navigationModel, session, snapshot) }
    var stressModel: KoModel? { koModel }
    var stressModelReceived: (() -> Void)?
    func stressEdit(_ edit: KoSchema.Edit) { editor?.submit(edit) }
    func stressDelete(_ pane: PaneID) {
        guard let client = attachment.client else { return }
        DispatchQueue.global(qos: .utility).async { try? client.delete(KO_DELETE_PANE, pane) }
    }
    #endif

    var sidebarScope: SidebarScope? {
        guard let session = model.session, let window = model.window else { return nil }
        let position = previewPick?.0 ?? snapshot?.client
        return SidebarScope(session: session, presentation: .selected(window: previewPick?.0.window ?? window, pane: position), windows: navigationModel.windows.map(\.id))
    }

    var sidebarContents: (WindowOwner) -> SidebarContent? = { .current($0.currentSidebarContent) }
    var currentSidebarContent: SidebarContent.Current {
        let target = snapshot.flatMap { snapshot in navigation.session.map { SessionMenuRow.Target(place: connection.id, instance: snapshot.serverInstance, session: $0) } }
        return SidebarContent.Current(target: target, snapshot: snapshot.map(reorder.state.project), scope: sidebarScope, projection: projection)
    }
    func refreshSidebar() {
        if let content = sidebarContents(self) { sidebar.list.show(content) }
    }

    private func updateTabs(_ projected: Snapshot?? = nil) {
        let selected = koModel?.selection.pane
        let activePanes = Dictionary(uniqueKeysWithValues: (koModel?.layout.layout.windows ?? []).map { window in
            (window.id, selected.flatMap { window.panes.contains($0) ? $0 : nil } ?? window.focus)
        })
        let shown = projected ?? snapshot.map(reorder.state.project)
        let next = model.navigation(shown, activePanes: activePanes)
        if sidebar.tabs.entries != next.tabs { sidebar.tabs.entries = next.tabs }
        sidebar.tabs.scope = next.model.session.map { .init(session: $0, generation: generation, instance: snapshot?.serverInstance) }
        let changed = navigationModel != next.model
        navigationModel = next.model
        if let attachingTitle { sidebar.updateSessionTitle(openingSessions.latestName ?? attachingTitle, hostLabel: host == .local ? nil : host.label, starting: openingSessions.latestName != nil) }
        else { sidebar.updateSession(next.model, hostLabel: host == .local || next.model.session == nil ? nil : host.label, starting: openingSessions.latestName) }
        refreshSidebar()
        updatePeople()
        if changed { menuChanged() }
    }

    func showWindow(_ window: WindowID, keepingFocus: Bool = false) {
        guard let ko = koModel, ko.layout.layout.window(window) != nil else { return }
        shownWindow = window
        session?.update(ko.layout.layout.openSessions, shown: window, selected: ko.selection.pane, marks: ko.runtimeMarks)
        if let session { present(session, keepingFocus: keepingFocus) }
    }

    private func present(_ view: SessionView, projected: Snapshot?? = nil, keepingFocus: Bool = false) {
        window.title = placeTitle(model.title)
        if model.session == nil { received.snapshot = nil }
        updateTabs(projected)
        if view.superview == nil {
            session?.removeFromSuperview()
            session = view
            view.frame = sidebar.content.bounds
            sidebar.content.addSubview(view, positioned: .below, relativeTo: banner)
        }
        view.show(model.window, keepingFocus: keepingFocus)
        if focusTarget != nil { focusSelected() }
        ready()
        let shown = shownPanes
        let instance = snapshot?.serverInstance
        if displayedInstance != instance || presented?.panes != shown {
            presented = instance.map { ($0, shown) }
            let generation = generation
            DispatchQueue.main.async { [weak self] in
                guard let self, accepts(generation) else { return }
                Notifier.shared.observeSeen(host: host)
            }
        }
    }

    var canPrompt: Bool {
        guard let session = currentSession else { return false }
        return snapshot?.promptPanes.contains { $0.session == session.id && $0.agent } == true
    }

    func windowName(_ id: WindowID) -> String {
        session?.windowName(id) ?? id.description
    }

    func promptDelivered(pane: PaneID) { session?.pane(pane)?.promptDelivered() }

    func promptSource(_ position: Snapshot.Position, quote: String?, preselect: KoSchema.PromptTarget? = nil) -> PromptSource? {
        guard let snapshot else { return nil }
        return PromptSource(owner: self, connection: connection, instance: snapshot.serverInstance, session: position.session, window: position.window, pane: position.pane,
                            windowName: windowName(position.window), quote: quote, preselect: preselect)
    }

    // The runtimes that the server offers, and the runtime of the pane in focus.
    var runtimes: [KoSchema.ClientRuntime] {
        #if KIDO_VISUAL
        if let testRuntimes { return testRuntimes.list }
        #endif
        return koModel?.runtimes.map(\.runtime) ?? []
    }

    // The runtime of the pane that this client selected: the host has none.
    var focusedRuntime: String? {
        #if KIDO_VISUAL
        if let testRuntimes { return testRuntimes.focused }
        #endif
        return koModel.flatMap { model in model.current.flatMap { model.pane($0.pane)?.runtime } }
    }

    var currentSession: SessionNodes? {
        snapshot?.sessions.first { $0.id == navigation.session }
    }

    private var currentWindow: (id: WindowID, name: String)? {
        guard canNavigate, welcomed, attachment.client != nil else { return nil }
        return navigation.windows.first { $0.id == navigation.window }.map { ($0.id, $0.name) }
    }

    func closeCurrentWindow() {
        guard let current = currentWindow else { return window.close() }
        confirmClose(.window(current.id), name: current.name)
    }

    private func connecting() {
        down("Connecting to \(hostTitle)…", "", button: nil)
    }

    @objc func ensureSession() {
        connecting()
        create(.ensureSession(.init(name: "session", new: .init())), visit: .automatic) { [weak self] error in
            guard let self, let error else { return }
            down("Could not create a session", error, button: "Retry", action: #selector(ensureSession))
        }
    }

    // An edit that makes a session or a window selects it.
    private func create(_ edit: KoSchema.Edit, visit: VisitCause = .user, done: ((String?) -> Void)? = nil) {
        if visit == .user { cancelInitialAction() }
        guard let editor else {
            done?("\(host.label) is not connected.")
            return
        }
        let generation = generation, submittedSelection = selectionIntent
        editor.submit(edit) { [weak self] result in
            guard let self, accepts(generation) else { return }
            switch result {
            case .success(let edited):
                done?(nil)
                if selectionIntent == submittedSelection, let client = attachment.client {
                    let request: UInt64?
                    switch edited.target {
                    case .session(let created)?: request = try? client.select(KO_SELECT_SESSION, created.session)
                    case .window(let created)?: request = try? client.select(KO_SELECT_WINDOW, created.window)
                    case .pane?, nil: request = nil
                    }
                    if let request, visit == .user {
                        seedHistory()
                        navigationPhase = .waiting(SelectionWait(focus: .sidebar, cause: visit))
                        navigationPhase.sent(request)
                    }
                }
            case .failure(let error):
                if let done { done("\(error)") }
                else { notice(edit.failureTitle, failureText(error)) }
            }
        }
    }

    func createSession(_ name: String, done: ((String?) -> Void)? = nil) {
        guard let koModel else { return create(.addSession(.init(name: name, new: .init())), done: done) }
        create(koModel.newSession(name), done: done)
    }

    private func newSessionName(_ model: KoModel?) -> String {
        let names = Set(model?.layout.layout.openSessions.map(\.name) ?? [])
        return (1...).lazy.map { $0 == 1 ? "session" : "session \($0)" }.first { !names.contains($0) }!
    }
    @objc func newSession() {
        cancelInitialAction()
        guard editor != nil else { return }
        createSession(newSessionName(koModel))
    }

    func newWindow(in target: SessionID? = nil, _ runtime: NewPaneRuntime = .inherit, from pane: PaneID? = nil, running program: NewPaneProgram = .shell) {
        cancelInitialAction()
        let placement = pane.flatMap { projection.placements[$0] }
        guard let id = target ?? placement?.session ?? model.session,
              let edit = koModel?.newWindow(in: id, after: placement?.window ?? model.window, runtime, from: pane ?? koModel?.selection.pane,
                                            running: program) else { return }
        create(edit)
    }

    enum PromptRequest: Equatable {
        case resolve(from: PaneID)
        case send(from: PaneID, to: KoSchema.PromptTarget, text: String)
    }
    enum PromptReply: Equatable {
        case candidates([KoSchema.Candidate])
        case sent
    }

    // A prompt call of the core, off the main queue; the result arrives on main while this
    // connection lasts.
    func prompt(_ request: PromptRequest, done: @escaping @MainActor (Result<PromptReply, Error>) -> Void) {
        #if KIDO_VISUAL
        if let testPrompt { return testPrompt(request, done) }
        #endif
        guard let client = attachment.client else { return done(.failure(KoError(code: KO_ERR_NO_SERVER, detail: "\(host.label) is not connected"))) }
        let generation = generation
        Task {
            let result = await Task.detached { () -> Result<PromptReply, Error> in
                Result {
                    switch request {
                    case .resolve(let caller): return PromptReply.candidates(try client.promptCandidates(from: caller))
                    case .send(let caller, let target, let text):
                        try client.prompt(from: caller, to: target, text)
                        return PromptReply.sent
                    }
                }
            }.value
            if accepts(generation) { done(result) }
        }
    }

    func moveSession(_ pane: PaneID) -> KoSchema.OpenSession? {
        koModel?.layout.layout.locate(pane)?.session
    }

    func submitSelecting(_ edit: KoSchema.Edit) {
        let source: WindowID? = edit.movedPane.flatMap { koModel?.layout.layout.locate($0) }.flatMap {
            if case .tiled(let window) = $0.place { window.id } else { nil }
        } ?? shownWindow
        let keyFloat: FloatWindow? = if case .breakPane(let move) = edit, move.source == nil,
                                        let host = session?.pane(move.pane)?.window as? FloatWindow, host.isKeyWindow { host }
            else { nil }
        editor?.submit(edit) { [weak self] result in
            guard let self else { return }
            guard case .success(let edited) = result else {
                if case .failure(let error) = result { notice(edit.failureTitle, failureText(error)) }
                if let source, source != shownWindow { showWindow(source) }
                return
            }
            guard let pane = Kido.selectedPane(by: edit, edited), let location = edited.snapshot.layout.locate(pane) else { return }
            let window: WindowID?
            switch location.place {
            case .tiled(let tiled): window = tiled.id
            case .float: window = source
            }
            guard let window else { return }
            let cause: VisitCause
            if source != window, let source, let left = edited.snapshot.layout.window(source),
               let session = edited.snapshot.layout.openSessions.first(where: { $0.windows.contains { $0.id == source } }) {
                cause = .relocated(from: .init(session: session.id, window: source, pane: left.focus))
            } else {
                cause = switch edit {
                case .float, .unfloat, .dock, .dockWindow, .swap: source == window ? .automatic : .user
                default: .user
                }
            }
            if keyFloat != nil, NSApp.keyWindow == nil || NSApp.keyWindow === keyFloat || owns(NSApp.keyWindow) {
                self.window.makeFirstResponder(nil)
                self.window.makeKeyAndOrderFront(nil)
            }
            perform(.relayout(.init(session: location.session.id, window: window, pane: pane)), cause: cause)
        }
    }

    private func dockingWindow(for source: KoSchema.OpenSession, place: KoSchema.Layout.Place) -> KoSchema.Window? {
        if case .tiled(let window) = place { return window }
        if model.session == source.id, let window = source.windows.first(where: { $0.id == model.window }) { return window }
        for id in session?.recent ?? [] {
            if let window = source.windows.first(where: { $0.id == id }) { return window }
        }
        return source.windows.first
    }

    func floatState(_ pane: PaneID) -> PaneFloatState? {
        guard let location = koModel?.layout.layout.locate(pane), let window = dockingWindow(for: location.session, place: location.place) else { return nil }
        return location.session.floatState(pane, in: window)
    }

    func paneCommand(_ command: PaneCommand, _ pane: PaneID, _ runtime: NewPaneRuntime = .inherit) {
        guard CommandScope(command).isAvailable else { return }
        if case .float = command, let floatOwner, floatOwner !== self { return floatOwner.paneCommand(command, pane, runtime) }
        switch command {
        case .close, .forceClose:
            let name = projection.items[pane]?.item.rowTitle ?? pane.description
            let force: Bool = if case .forceClose = command { true } else { false }
            return confirmClose(.pane(pane), name: name, force: force)
        case .window(let step): return selectWindow(step)
        case .newWindow(let program): return newWindow(in: nil, runtime, from: pane, running: program)
        default: break
        }
        guard let koModel, let location = koModel.layout.layout.locate(pane),
              let window = dockingWindow(for: location.session, place: location.place),
              let action = command.action(pane, in: window, session: location.session, new: koModel.newPane(from: pane, runtime), cell: session?.cell ?? .zero, parent: koModel.pane(pane)?.parent) else { return }
        switch action {
        case .edit(let edit):
            let remembered: KoSchema.Edit? = if case .float = edit {
                session?.floatLayers[location.session.id]?.floatAgainEdit(pane)
            } else { nil }
            submitSelecting(remembered ?? edit)
        case .select(let target): session?.selectPane(target)
        }
    }

    func selectWindow(_ step: WindowStep) {
        if let navigation = navigationModel.select(step) { perform(navigation) }
    }

    private func cancelInitialFocus() {
        switch initialSelection {
        case .requested(let target): initialSelection = .requested(target.withoutFocus())
        case .restoring(let target): initialSelection = .restoring(target.withoutFocus())
        case .awaiting(let target, let request): initialSelection = .awaiting(target.withoutFocus(), request: request)
        case .awaitingRestore(let target, let request): initialSelection = .awaitingRestore(target.withoutFocus(), request: request)
        case .selected(let target, let cause): initialSelection = .selected(target.withoutFocus(), cause)
        case .automatic, .create, .creating, .complete: break
        }
    }

    private func cancelInitialAction() {
        switch initialSelection {
        case .requested(let target), .restoring(let target), .awaiting(let target, _), .awaitingRestore(let target, _), .selected(let target, _):
            initialSelection = attachment.client == nil ? .requested(.init(instance: target.instance, session: target.session)) : .complete
        case .automatic, .create, .creating, .complete: break
        }
    }

    func supersedeIntent() {
        navigationPhase = .idle
        focusTarget = nil
    }

    func runtimeLabel(_ key: RuntimeKey) -> String {
        guard case .session(let source) = key.source else { return key.name }
        let session = koModel?.layout.layout.openSessions.first { $0.id == source.id }
        return key.name + " — " + (session?.name ?? source.id.description)
    }

    private var stoppingRuntimes: [RuntimeKey] = []

    private func runtime(_ key: RuntimeKey) -> KoSchema.ClientRuntime? {
        runtimes.first { $0.key == key }
    }

    private func updatePeople() {
        for view in session?.retainedPanes ?? [] { view.people = projection.items[view.pane]?.item.people ?? [] }
        sidebar.list.peopleSection.rows = (koModel?.peopleSorted ?? []).map { present, mark in
            let place = personPlace(present)
            return .init(login: mark.login, name: mark.long, place: place.text, tooltip: mark.tooltip, reachable: place.target != nil)
        }
    }

    /// Where a person is: the first of their devices that shows a pane.
    func personPlace(_ present: KoSchema.Present) -> (text: String, target: Snapshot.Position?) {
        guard let pane = present.devices.lazy.compactMap(\.pane).first,
              let target = projection.placements[pane], let entry = projection.items[pane] else { return ("", nil) }
        guard target.session == model.session else {
            return (koModel?.layout.layout.session(target.session)?.name ?? "", target)
        }
        if case .tiled(let window) = entry.placement, let index = model.windows.firstIndex(where: { $0.id == window }) {
            return ("\(index + 1) \(entry.item.rowTitle)", target)
        }
        return (entry.item.rowTitle, target)
    }

    func goToPerson(_ login: String) {
        guard let present = koModel?.people.first(where: { $0.person.login == login }),
              let target = personPlace(present).target else { return }
        perform(.jump(target))
    }

    func updateRuntimeSection() {
        stoppingRuntimes.removeAll { key in
            guard let runtime = runtime(key) else { return true }
            switch runtime.state {
            case .starting, .up: return false
            case .down, .failed: return true
            }
        }
        let section = sidebar.list.runtimeSection
        section.enabled = canNavigate
        section.configError = koModel?.runtimesError
        section.rows = (koModel?.runtimes ?? []).filter(\.section).map { entry in
            let runtime = runtime(entry.runtime.key) ?? entry.runtime
            return .init(runtime: runtime, panes: entry.livePanes, stopping: stoppingRuntimes.contains(runtime.key))
        }
    }

    private func startRuntime(_ key: RuntimeKey) {
        guard canNavigate, !stoppingRuntimes.contains(key),
              let runtime = runtime(key) else { return }
        switch runtime.state { case .down, .failed: break; case .up, .starting: return }
        confirmCommand("Start", title: "Start “\(key.name)”", warning: nil, failure: "Runtime command failed") { try $0.runtimeUp(key) }
    }

    func canShutDownRuntime(_ key: RuntimeKey) -> Bool {
        guard canNavigate, !stoppingRuntimes.contains(key), let runtime = runtime(key) else { return false }
        switch runtime.state { case .starting, .up: return true; case .down, .failed: return false }
    }

    func runtimePaneCount(_ key: RuntimeKey) -> Int {
        koModel?.runtimes.first { $0.runtime.key == key }?.livePanes ?? 0
    }

    @objc func shutDownRuntimeItem(_ sender: NSMenuItem) {
        guard let mark = sender.representedObject as? RuntimeMark else { return }
        shutDownRuntime(mark.key)
    }

    func shutDownRuntime(_ key: RuntimeKey) {
        guard canShutDownRuntime(key) else { return }
        let count = runtimePaneCount(key)
        let warning = count == 1 ? "1 pane runs in this runtime. Shutting it down ends the pane."
            : "\(count) panes run in this runtime. Shutting it down ends them."
        confirmCommand("Shut Down", title: "Shut down “\(key.name)”?", warning: count > 0 ? warning : nil, failure: "Runtime command failed", sending: { [weak self] in
            self?.stoppingRuntimes.append(key)
            self?.updateRuntimeSection()
        }, completed: { [weak self] in
            self?.stoppingRuntimes.removeAll { $0 == key }
            self?.updateRuntimeSection()
        }) { try $0.runtimeDown(key) }
    }

    func showProgramFailure(_ failure: KoSchema.ProgramFailure) {
        let pane = session?.pane(failure.pane)
        let family = runtime.values.font.family ?? GhosttyRuntime.systemFontFamily
        let font = NSFont(name: family, size: 11) ?? NSFont.monospacedSystemFont(ofSize: 11, weight: .regular)
        notices.showProgram(ProgramNotice(failure: failure, time: Date(), font: font,
            paper: pane?.paperColor ?? runtime.background, ink: runtime.foreground,
            log: host == .local ? URL(fileURLWithPath: connection.serverDir).appendingPathComponent("log") : nil))
    }

    private func whenPageRuns(_ target: CloseTarget, of connection: Connection, _ body: @escaping () -> Void) {
        guard self.connection === connection, case .pane(let id) = target, let page = session?.webview(id) else { return body() }
        page.whenRunning(body)
    }

    func confirmClose(_ target: CloseTarget, name: String, force: Bool = false) {
        guard let instance = snapshot?.serverInstance else { note("close dropped \(target): no server"); return }
        let closing = connection.closeProjection
        if case .pane(let pane) = target, let item = closing.items[pane]?.item,
           item.pane.rootCloseable || connection.closeIntents[.init(instance: instance, pane: pane)] != nil,
           let position = closing.placements[pane] {
            return closeProgram(pane, name: name, connection: connection, projection: closing,
                destination: .init(place: connection.id, instance: instance, session: position.session), force: force)
        }
        let generation = generation
        let host: FloatWindow? = if case .pane(let id) = target { session?.pane(id)?.window as? FloatWindow } else { nil }
        confirmClose(target, name: name, scope: closeScope(projection, target: target, delegating: false), of: connection, host: host) { [weak self] in
            guard let self else { note("close dropped \(target): owner released"); return }
            sendCommand("Close", generation: generation, instance: instance, failure: "Pane command failed", sending: { note("close sent \(target)") }) { client in
                switch target {
                case .pane(let id): try client.delete(KO_DELETE_PANE, id)
                case .window(let id): try client.delete(KO_DELETE_WINDOW, id)
                case .session(let id): try client.delete(KO_DELETE_SESSION, id)
                }
            }
        }
    }

    func closeProgram(_ pane: PaneID, name: String, connection: Connection, projection: PaneProjection, destination: SessionMenuRow.Target, force: Bool) {
        guard alive, preparedAlert == nil, sheet == nil else { return }
        guard connection.validates(destination), let item = projection.items[pane]?.item else { return }
        let key = Connection.PaneKey(instance: destination.instance, pane: pane)
        let target = CloseTarget.pane(pane)
        let host: FloatWindow? = if self.connection === connection { session?.pane(pane)?.window as? FloatWindow } else { nil }
        let delete = { [weak self] in
            guard let self, alive else { return }
            connection.delete(target, in: destination) { [weak self] error in
                if let error { self?.notice("Pane command failed", error) }
            }
        }
        let pending = connection.closeIntents[key] != nil
        if force || pending {
            supersedeIntent()
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = pending && !force ? "“\(name)” has not answered" : "Force close “\(name)”?"
            alert.informativeText = pending && !force
                ? "Kido asked the program to close. It can be busy, or it can be stuck. A forced close loses changes that it has not saved."
                : "The program gets no chance to save or to ask. Changes that it has not saved are lost."
            let children = max(0, closeScope(projection, target: target).panes - 1)
            if force, children > 0 { alert.informativeText += children == 1 ? " Its 1 child pane closes too." : " Its \(children) child panes close too." }
            alert.addButton(withTitle: "Force Close").keyEquivalent = "\r"
            alert.addButton(withTitle: pending && !force ? "Wait" : "Cancel").keyEquivalent = "\u{1b}"
            prepareAlert(alert, on: host) { [weak self] response in if response == .alertFirstButtonReturn { self?.whenPageRuns(target, of: connection, delete) } }
            return
        }
        guard item.acceptsRootClose else {
            confirmClose(target, name: name, scope: closeScope(projection, target: target, delegating: false), of: connection, host: host, perform: delete)
            return
        }
        let send = { [weak self] in
            guard let self, alive, connection.validates(destination) else { return }
            let projection = connection.closeProjection
            guard let item = projection.items[pane]?.item else { return }
            guard item.acceptsRootClose else {
                confirmClose(target, name: name, scope: closeScope(projection, target: target, delegating: false), of: connection, host: host, perform: delete)
                return
            }
            guard let intent = connection.beginClose(key) else { return }
            Task { [weak self] in
                do {
                    let posted = try await connection.closeRoot(destination, pane: pane)
                    note("close message sent pane=\(pane)")
                    connection.finishClose(key, id: intent, state: posted.state)
                } catch {
                    if (error as? KoError)?.code == KO_ERR_REFUSED {
                        guard connection.refuseClose(key, id: intent), let self, alive, connection.validates(destination) else { return }
                        let projection = connection.closeProjection
                        guard projection.items[pane] != nil else { return }
                        confirmClose(target, name: name, scope: closeScope(projection, target: target, delegating: false), of: connection, host: host, perform: delete)
                    } else { connection.finishClose(key, id: intent, state: nil) }
                }
            }
        }
        confirmClose(target, name: name, scope: closeScope(projection, target: target), of: connection, host: host, perform: send)
    }

    static let deleteClosedSessionBody = "This removes the saved session and its windows. It cannot be undone."

    func confirmClose(_ target: CloseTarget, name: String, scope: CloseScope, of connection: Connection, host: FloatWindow? = nil, perform: @escaping () -> Void) {
        guard alive else { note("close dropped \(target): owner closed"); return }
        guard preparedAlert == nil else { note("close dropped \(target): alert prepared"); return }
        guard sheet == nil else { note("close dropped \(target): sheet attached"); return }
        supersedeIntent()
        guard scope.ask else { return whenPageRuns(target, of: connection, perform) }
        note("close asked \(target)")
        let noun = switch target { case .pane: "pane"; case .window: "window"; case .session: "session" }
        let alert = NSAlert()
        alert.alertStyle = .warning
        let confirm: NSButton
        switch scope {
        case .panes(let count, let running):
            alert.messageText = closeTitle(name)
            alert.informativeText = count == 1
                ? "A program is still running in this \(noun). Closing the \(noun) will end it."
                : "Closing will end \(count) panes, including all child panes. Programs are still running in \(running) of these panes."
            confirm = alert.addButton(withTitle: "Close")
        case .savedSession:
            alert.messageText = "Delete “\(name)”?"
            alert.informativeText = Self.deleteClosedSessionBody
            confirm = alert.addButton(withTitle: "Delete")
            confirm.hasDestructiveAction = true
        }
        confirm.keyEquivalent = "\r"
        alert.addButton(withTitle: "Cancel").keyEquivalent = "\u{1b}"
        prepareAlert(alert, on: host) { [weak self] response in if response == .alertFirstButtonReturn { self?.whenPageRuns(target, of: connection, perform) } }
    }

    private func confirmCommand(_ verb: String, title: String, host: FloatWindow? = nil, warning: String?, failure: String, sending: @escaping () -> Void = {}, completed: @escaping () -> Void = {}, send: @escaping @Sendable (KoClient) throws -> Void) {
        guard preparedAlert == nil else { note("command \(verb) dropped: alert prepared"); return }
        guard sheet == nil else { note("command \(verb) dropped: sheet attached"); return }
        guard let instance = snapshot?.serverInstance else { note("command \(verb) dropped: no server"); return }
        supersedeIntent()
        let generation = generation
        let perform = { [weak self] in
            guard let self else { note("command \(verb) dropped: owner released"); return }
            sendCommand(verb, generation: generation, instance: instance, failure: failure, sending: sending, completed: completed, send: send)
        }
        guard let warning else { perform(); return }
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = title
        alert.informativeText = warning
        alert.addButton(withTitle: verb).keyEquivalent = "\r"
        alert.addButton(withTitle: "Cancel").keyEquivalent = "\u{1b}"
        prepareAlert(alert, on: host) { response in if response == .alertFirstButtonReturn { perform() } }
    }

    private func sendCommand(_ verb: String, generation: Int, instance: ServerInstance, failure: String, sending: () -> Void, completed: @escaping () -> Void = {}, send: @escaping @Sendable (KoClient) throws -> Void) {
        guard accepts(generation) else { note("command \(verb) dropped: generation changed or owner closed"); return }
        guard welcomed else { note("command \(verb) dropped: not welcomed"); return }
        guard snapshot?.serverInstance == instance else { note("command \(verb) dropped: server changed"); return }
        guard let client = attachment.client else { note("command \(verb) dropped: no client"); return }
        sending()
        Task { [weak self] in
            do {
                try await Task.detached { try send(client) }.value
            } catch {
                if self?.accepts(generation) == true { self?.notice(failure, failureText(error)) }
            }
            if self?.accepts(generation) == true { completed() }
        }
    }

    func reveal() {
        guard !background else { return }
        NSApp.activate(ignoringOtherApps: true)
        window.deminiaturize(nil)
        window.makeKeyAndOrderFront(nil)
    }

    @discardableResult private func selectTab(_ id: WindowID, waiting: SelectionWait, client: KoClient) throws -> Bool {
        guard let window = koModel?.layout.layout.window(id) else { return false }
        navigationPhase = .selecting(window.focus, waiting)
        navigationPhase.sent(try client.select(KO_SELECT_PANE, window.focus))
        return true
    }

    @discardableResult private func beginWindowSwitch(_ direction: WindowDirection, from current: WindowID?, waiting: SelectionWait, client: KoClient) throws -> Bool {
        let windows = navigationModel.windows
        guard windows.count > 1, let index = windows.firstIndex(where: { $0.id == current }) else { return false }
        let next = switch direction {
        case .next: (index + 1) % windows.count
        case .previous: (index + windows.count - 1) % windows.count
        }
        return try selectTab(windows[next].id, waiting: waiting, client: client)
    }

    private func seedHistory() {
        guard history.isEmpty, let active = model.window.flatMap({ session?.windows[$0]?.active }),
              let position = projection.placements[active] else { return }
        history.push(position)
    }

    func canGo(_ step: NavigationHistory.Step) -> Bool {
        guard CommandScope.mainWindow.isAvailable, canNavigate else { return false }
        return history.target(step, skipping: koModel?.layout.layout.closedSessions ?? []) != nil
    }

    func go(_ step: NavigationHistory.Step) {
        guard CommandScope.mainWindow.isAvailable, canNavigate, let target = history.target(step, skipping: koModel?.layout.layout.closedSessions ?? []) else { return }
        perform(.jump(target), cause: .history(step, to: target))
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        guard CommandScope(item).isAvailable else { return false }
        return switch item.action {
        case #selector(navigateHistoryBack(_:)): canGo(.back)
        case #selector(navigateHistoryForward(_:)): canGo(.forward)
        default: true
        }
    }

    private func selectSession(_ session: SessionID, client: KoClient, model: KoModel? = nil) throws -> UInt64 {
        let request = try client.select(KO_SELECT_SESSION, session)
        if case .closed(let closed) = (model ?? koModel)?.layout.layout.sessionEntry(session) {
            openingSessions.sent(session: session, name: closed.name, request: request)
            updateTabs()
            snapshotReceived()
        }
        return request
    }

    @objc func navigateHistoryBack(_ sender: Any?) { go(.back) }
    @objc func navigateHistoryForward(_ sender: Any?) { go(.forward) }

    func perform(_ navigation: Navigation, focus: SelectionFocus = .pane, cause: VisitCause = .user, selectionAlreadyRequested: Bool = false) {
        if case .selectSession(let session) = navigation, openingSessions.contains(session) { return }
        let recordsSelection = cause != .automatic && !selectionAlreadyRequested
        switch navigation {
        case .jump, .selectWindow, .selectSession, .switchSession:
            if recordsSelection { selectionIntent += 1 }
        case .switchWindow, .relayout, .releaseSideFocus: break
        }
        if transition == nil { cancelInitialAction() }
        pendingJump = nil
        if case .switchWindow(let next) = navigation,
           navigationPhase.enqueue(WindowDirection(next: next), focus: focus, cause: cause) {
            if recordsSelection { selectionIntent += 1 }
            return
        }
        switch navigation {
        case .jump(let target), .relayout(let target):
            if case .jump = navigation, case .float? = koModel?.layout.layout.locate(target.pane)?.place,
               let floatOwner, floatOwner !== self {
                return floatOwner.perform(navigation, focus: focus, cause: cause, selectionAlreadyRequested: selectionAlreadyRequested)
            }
            sidebar.list.select(target)
        default: break
        }
        supersedeIntent()
        if case .releaseSideFocus = navigation { return sidebar.list.leave() }
        guard let client = attachment.client else { return }
        if cause.userVisit { seedHistory() }
        let wait = SelectionWait(focus: focus, cause: cause)
        defer {
            if let request = navigationPhase.request {
                if cause.userVisit { pendingRecordPick = nil }
                if let transition {
                    cancelInitialAction()
                    transition.supersede()
                    transition.stage = .leaving(request, transition.target)
                }
            }
        }
        do {
            switch navigation {
            case .jump(let target), .relayout(let target):
                navigationPhase = .selecting(target.pane, wait)
                if let window = koModel?.layout.layout.window(target.window),
                   let zoom = window.effectiveZoom, zoom != target.pane, window.panes.contains(target.pane) {
                    editor?.submit(.zoom(KoSchema.EditZoom(pane: nil, window: window.id)))
                }
                navigationPhase.sent(try client.select(KO_SELECT_PANE, target.pane))
            case .selectWindow(_, let window):
                try selectTab(window, waiting: wait, client: client)
            case .selectSession(let session):
                navigationPhase = .waiting(wait)
                navigationPhase.sent(try selectSession(session, client: client))
            case .switchSession(let next):
                navigationPhase = .waiting(wait)
                navigationPhase.sent(try client.switchOver(KO_OVER_SESSION, next ? KO_DIRECTION_NEXT : KO_DIRECTION_PREVIOUS))
            case .switchWindow(let next):
                if try beginWindowSwitch(WindowDirection(next: next), from: navigationModel.window, waiting: wait, client: client), recordsSelection {
                    selectionIntent += 1
                }
            case .releaseSideFocus: break
            }
        } catch {
            navigationPhase = .idle
            let title: String = switch navigation {
            case .jump, .relayout: "Could not select the pane"
            case .selectWindow, .switchWindow: "Could not select the window"
            case .selectSession, .switchSession: "Could not select the session"
            case .releaseSideFocus: "Could not select the pane"
            }
            notice(title, failureText(error))
        }
    }

    func submit(_ move: ReorderMove) {
        guard let snapshot, let editor, let edit = snapshot.reorderEdit(move), let token = reorder.state.submit(move, to: snapshot) else { return }
        supersedeIntent()
        showOrder()
        editor.submit(edit) { [weak self] result in
            let error: String? = if case .failure(let error) = result { failureText(error) } else { nil }
            if let text = self?.settleOrder({ $0.complete(token, error: error) }) {
                self?.notice(edit.failureTitle, text)
            }
        }
    }

    @discardableResult private func settleOrder(_ change: (inout ReorderState) -> String?) -> String? {
        let before = reorder.state
        let error = change(&reorder.state)
        guard reorder.state != before else { return nil }
        showOrder()
        return error
    }

    private func showOrder() {
        let projected = snapshot.map(reorder.state.project)
        sidebar.tabs.animated { updateTabs(projected) }
    }

    func focusSelected() {
        if let target = focusTarget {
            switch target {
            case .pane(let position):
                if case .float? = koModel?.layout.layout.locate(position.pane)?.place {
                    guard session?.floatLayers[position.session]?.active == position.pane else { return }
                    focusTarget = nil
                    session?.focusPane(position.pane)
                    return
                }
                guard let placement = projection.placements[position.pane],
                      model.session == placement.session, model.window == placement.window,
                      session?.windows[placement.window]?.active == position.pane else { return }
            case .window(let s, let w):
                guard model.session == s, model.window == w, session?.windows[w]?.active != nil else { return }
            }
            focusTarget = nil
        }
        if let selectedPane, selectedPane.window is FloatWindow { session?.focusPane(selectedPane.pane) } else { session?.focusActive() }
    }

    var selectedPane: PaneView? {
        guard let koModel, let selected = koModel.selection.pane, case .float? = koModel.layout.layout.locate(selected)?.place else { return session?.activePane }
        return session?.pane(selected).flatMap { $0.window is FloatWindow ? $0 : nil }
    }


    private func ready() {
        floatAnchorFrame = window.frame
        updateReconnectBanner()
        guard retryingLoss == nil, welcomed, model.session != nil, let client = attachment.client, session?.client === client else { return }
        if !banner.isHidden {
            banner.isHidden = true
            focusSelected()
        }
    }

    func accepts(_ token: Int) -> Bool {
        alive && generation == token
    }

    private func invalidate(keepingSnapshot: Bool = false) {
        if keepingSnapshot, let target = transition?.target {
            target.page.isHidden = true
            pendingRecordPick = target.pick
        }
        uncoverRecord(focus: false)
        cancelReconnectBanner()
        openingSessions = SessionOpening()
        focusTarget = nil
        navigationPhase = .idle
        generation += 1
        receiving = false
        presented = nil
        stoppingRuntimes = []
        updateRuntimeSection()
        uploads.values.forEach { $0.task.cancel() }
        Upload.cancelPromises(Array(uploads.keys))
        uploads = [:]
        releaseUploadPrompt()
        if let (connection, claim) = connectionSheet { connection.finishSheet(claim, dismissed: false) }
        connectionSheet = nil
        let alertHost: NSWindow = preparedAlert?.host ?? window
        preparedAlert = nil
        if let sheet { alertHost.endSheet(sheet, returnCode: .abort) }
        initial?.cancel()
        initial = nil
        reorder.state.reset()
        editor = nil
        session?.endAnswers()
        if alive, let seen = attachment.client?.keepSeen() {
            histories[host, default: History()].seen = seen
        }
        attachment.client?.close()
        attachment = .absent
        if keepingSnapshot {
            session?.retainedPanes.forEach { $0.detach() }
        } else {
            session?.close()
            session = nil
            received = Received()
            updateTabs()
        }
        window.title = host == .local ? "Local" : hostTitle
    }

    func close() {
        if alive { window.close() }
    }

    func windowWillClose(_ notification: Notification) {
        guard alive, notification.object as? NSWindow === window else { return }
        saveFrame()
        alive = false
        histories.removeAll()
        reconcileFloats()
        notices.stop()
        notices.close()
        Notifier.shared.forget(self)
        invalidate()
        attachment = .absent
        sidebar.dismissFloating()
        window.delegate = nil
        onClose()
    }
    @objc func focusSidebar(_ sender: Any?) { sidebar.focusSidebar(sender) }
    func windowDidBecomeKey(_ notification: Notification) {
        if let snapshot, let koModel {
            keptSession = .init(idSpace: koModel.idSpace, session: snapshot.client.session)
        }
        becameKey(); supersedeIntent(); menuChanged(); attend()
    }
    func windowDidResignKey(_ notification: Notification) {
        supersedeIntent(); attend()
        guard let lost = notification.object as? NSWindow else { return }
        if let move = movingFloat, lost === move.movingFloatHost {
            move.cancelDrag()
            if !window.isKeyWindow { sidebar.dismissFloating() }
            return
        }
        guard lost === window else { return }
        let eventFloat = NSApp.currentEvent?.window as? FloatWindow
        let next = NSApp.keyWindow
        let possibleFloatHandoff = movingFloat != nil || (eventFloat != nil && owns(eventFloat))
        if !possibleFloatHandoff || (next != nil && !owns(next)) {
            if let move = movingFloat {
                move.cancelDrag()
                sidebar.dismissFloating()
            } else if sidebar.isFloating {
                sidebar.list.leave()
            }
            return
        }
        DispatchQueue.main.async { [weak self] in
            guard let self, alive, !window.isKeyWindow else { return }
            if let move = movingFloat {
                guard move.movingFloatHost?.isKeyWindow != true else { return }
                move.cancelDrag()
                sidebar.dismissFloating()
            } else if sidebar.isFloating {
                sidebar.list.leave()
            }
        }
    }
    func windowDidMiniaturize(_ notification: Notification) {
        if notification.object as? NSWindow === window { notices.place() }
        attend()
    }
    func windowDidDeminiaturize(_ notification: Notification) {
        if notification.object as? NSWindow === window { notices.place() }
        attend()
    }
    func windowDidChangeOcclusionState(_ notification: Notification) { presentAlert(); attend() }
    func reloadConfig(font: Float?) { session?.reloadConfig(font: font) }
    func updateColorScheme() { session?.updateColorScheme() }
    var navigation: SessionModel { navigationModel }

    #if KIDO_VISUAL || KIDO_STRESS
    // The runtimes of an owner without a server, and the runtime of its selected pane.
    var testRuntimes: (list: [KoSchema.ClientRuntime], focused: String?)?
    #if KIDO_VISUAL
    private(set) var testClientID: String?
    private(set) var testSelectedEvents = 0
    private(set) var testSelectedRequest: UInt64?
    var testReconnectWait: (() async throws -> Void)?
    #endif
    var testBanner: Banner { banner }
    var testSession: SessionView? { session }
    var testModel: KoModel? {
        get { koModel }
        set { received.ko = newValue }
    }
    var testPrompt: ((PromptRequest, @escaping @MainActor (Result<PromptReply, Error>) -> Void) -> Void)?
    // An editor whose answers the test gives, for an owner without a server.
    private var testPerform: (@Sendable (KoSchema.Edit) throws -> KoSchema.Edited)?
    func testEditor(_ perform: @escaping @Sendable (KoSchema.Edit) throws -> KoSchema.Edited) {
        testPerform = perform
        makeEditor(perform)
    }
    var testEditing: Bool { editor?.holding == true }
    var testClient: KoClient? { attachment.client }
    func testInvalidateKeepingSnapshot() { invalidate(keepingSnapshot: true) }
    var testNavigationIdle: Bool { navigationPhase.isIdle }
    var testHistory: NavigationHistory { history }
    var testNavigationRequest: UInt64? { navigationPhase.request }
    func testReceive(_ event: KoEvent, client: KoClient? = nil) {
        if let client {
            connectionGeneration = connection.generation
            attachment = .awaiting(client)
        }
        handle(event)
    }
    var testAttended: Bool? { didSet { attend() } }
    func testReceive(_ snapshot: Snapshot) {
        if receiving, let client = attachment.client {
            receiving = false
            receive(client)
        }
        let previouslyAttended = Set(attendedPanes)
        defer { if previouslyAttended != Set(attendedPanes) { Notifier.shared.update(host: host) } }
        received.snapshot = snapshot
        received.projection = PaneProjection(snapshot)
        received.model = SessionModel(fixture: snapshot)
        adopt(snapshot)
    }
    #endif
}

private extension KoSchema.Edit {
    var failureTitle: String {
        switch self {
        case .addWindow: "Could not open a window"
        case .addFloat: "Could not open a float"
        case .split: "Could not split the pane"
        case .resizeBy, .resizePair: "Could not resize the pane"
        case .zoom, .toggleZoom: "Could not zoom the pane"
        case .float: "Could not move the float"
        case .addSession: "Could not create a session"
        case .renameSession: "Could not rename the session"
        case .reorderWindows: "Could not move the window"
        case .reorderSessions: "Could not move the session"
        case .equalize, .swap, .dock, .dockWindow, .unfloat, .breakPane, .renameWindow, .ensureSession:
            "Kido could not change the layout"
        }
    }
}
