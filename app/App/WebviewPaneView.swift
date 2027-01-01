import AppKit
import KoClientKit
import WebKit
import KoModel
import SidebarFeed

@MainActor private final class WebviewBridge: NSObject, WKURLSchemeHandler, WKScriptMessageHandler, WKScriptMessageHandlerWithReply {
    weak var owner: WebviewPaneView?
    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        if let owner { owner.webView(webView, start: task) }
        else { task.didFailWithError(URLError(.cancelled)) }
    }
    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) { owner?.webView(webView, stop: task) }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        owner?.userContentController(controller, didReceive: message)
    }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping @MainActor (Any?, String?) -> Void) {
        replyHandler(owner?.contextMenu(message), nil)
    }
}

private final class PageMenu: NSMenu {
    private(set) var choice: String?
    @objc func choose(_ item: NSMenuItem) { choice = item.representedObject as? String }
}

private final class WebviewBrowser: WKWebView {
    #if KIDO_VISUAL
    private(set) var visualKeyEvents = 0
    #endif
    var interrupt: (down: NSEvent, up: NSEvent?)?
    private var swallowed: Set<UInt16> = []
    private var shielded: Bool { paused || (window as? OwnerWindow)?.covered == true }
    var paused = false {
        didSet {
            guard paused != oldValue, window?.firstResponder === self, let context = super.inputContext else { return }
            if shielded { context.discardMarkedText(); context.deactivate() } else { context.activate() }
        }
    }

    override var inputContext: NSTextInputContext? { shielded ? nil : super.inputContext }
    override func validateUserInterfaceItem(_ item: any NSValidatedUserInterfaceItem) -> Bool {
        (!shielded || item.action == #selector(NSText.copy(_:))) && super.validateUserInterfaceItem(item)
    }
    override func validRequestor(forSendType sendType: NSPasteboard.PasteboardType?, returnType: NSPasteboard.PasteboardType?) -> Any? {
        shielded && returnType != nil ? nil : super.validRequestor(forSendType: sendType, returnType: returnType)
    }
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        #if KIDO_VISUAL
        visualKeyEvents += 1
        #endif
        return !shielded && super.performKeyEquivalent(with: event)
    }
    override func flagsChanged(with event: NSEvent) { if !shielded { super.flagsChanged(with: event) } }

    override func rightMouseDown(with event: NSEvent) {
        (nextResponder as? WebviewPaneView)?.press(event)
        super.rightMouseDown(with: event)
    }

    override func mouseDown(with event: NSEvent) {
        (nextResponder as? WebviewPaneView)?.press(event)
        super.mouseDown(with: event)
    }

    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        super.willOpenMenu(menu, with: event)
        guard !(menu is PageMenu) else { return }
        (nextResponder as? WebviewPaneView)?.cancelMenu()
        guard let page = nextResponder as? WebviewPaneView, page.inspected || page.pane?.runtime.values.webview.inspector != true else { return }
        menu.items.removeAll { $0.identifier?.rawValue == "WKMenuItemIdentifierInspectElement" }
    }

    override func keyDown(with event: NSEvent) {
        #if KIDO_VISUAL
        visualKeyEvents += 1
        #endif
        if shielded { swallowed.insert(event.keyCode); return }
        swallowed.remove(event.keyCode)
        if !event.isARepeat, PaneView.isWebviewInterrupt(event) { interrupt = (event, nil) }
        else if !event.isARepeat || (interrupt?.down.keyCode != event.keyCode && (nextResponder as? WebviewPaneView)?.pane?.webviewInterruptKey != event.keyCode) { interrupt = nil }
        super.keyDown(with: event)
    }

    override func keyUp(with event: NSEvent) {
        let pane = (nextResponder as? WebviewPaneView)?.pane
        if pane?.webviewInterruptKey == event.keyCode { pane?.keyUp(with: event) }
        else if interrupt?.down.keyCode == event.keyCode { interrupt?.up = event }
        else { pane?.keyUp(with: event) }
        guard swallowed.remove(event.keyCode) == nil, !shielded else { return }
        super.keyUp(with: event)
    }

    // Remove this override when the installed WebKit has https://bugs.webkit.org/show_bug.cgi?id=327446 fixed.
    @objc var allowsWritingToolsAffordance: Bool { false }
}

final class WebviewPaneView: NSView, WKNavigationDelegate, WKUIDelegate {
    override func doCommand(by selector: Selector) {
        // WebViewImpl sends unhandled Control keys as noop: after DOM dispatch, not as keyDown.
        if selector == NSSelectorFromString("noop:"), let browser = browser as? WebviewBrowser, let interrupt = browser.interrupt {
            browser.interrupt = nil
            guard let pane, case .terminal = pane.paneContent else { return }
            pane.keyDown(with: interrupt.down)
            if let up = interrupt.up { pane.keyUp(with: up) }
            return
        }
        super.doCommand(by: selector)
    }

    private static var rules: WKContentRuleList?
    private static var ruleWaiters: [(WKContentRuleList?) -> Void] = []
    weak var pane: PaneView?
    private weak var client: KoClient?
    let browser: WKWebView
    #if KIDO_VISUAL
    var visualKeyEvents: Int? { (browser as? WebviewBrowser)?.visualKeyEvents }
    var visualMenuPending: Bool { menuState != nil }
    #endif
    private let bridge: WebviewBridge
    private let placeholder = PagePlaceholder()
    private let shield = PageShield()
    let inspector: PageInspector
    private lazy var pause = PagePause(probe: { [weak self] answer in
        guard let self else { return }
        browser.callAsyncJavaScript("return true", arguments: [:], in: nil, in: .page) { [weak self] result in
            var runs = if case .success = result { true } else { false }
            #if KIDO_VISUAL
            if self?.visualHoldsProbe == true { runs = false }
            #endif
            answer(runs)
        }
    }, changed: { [weak self] in
        self?.showPause()
        self?.deliver()
        self?.retryPick()
    })
    private struct PendingDocument {
        let navigation: WKNavigation
        let generation: String
    }
    private enum Loading: Equatable { case blank, retained, spinner }
    private enum Document {
        enum Phase { case committed, finished }
        case waiting(Loading), loading(URL, PendingDocument, Loading), loaded(WKNavigation, Phase), failed(String)
        var loading: Loading? {
            switch self { case .waiting(let value), .loading(_, _, let value): value; case .loaded, .failed: nil }
        }
    }
    private enum DocumentError: CustomNSError {
        case http(Int)
        static var errorDomain: String { "KidoWebview" }
        var errorCode: Int { switch self { case .http(let status): status } }
        var errorUserInfo: [String: Any] { [NSLocalizedDescriptionKey: "HTTP \(errorCode)."] }
    }
    private var loadingDeadline: DispatchWorkItem?
    private var document = Document.waiting(.blank) {
        didSet {
            cancelMenu()
            if !finished { interruptedPick?() }
            if document.loading != oldValue.loading { updateLoadingDeadline() }
            renderDocument()
            answers.forEach { $0.documentChanged() }
            changed()
        }
    }
    /// The newest main-frame navigation that the policy allowed and that did not start. A same-document one never starts.
    private var proposed: URL?
    private var page: String?
    /// What the page said last. It goes with the view, not with the document.
    private var selection: ShownRecord?
    private var oldFields = false
    private var fieldsEnd: DispatchWorkItem?
    /// The count of the picks that the view got.
    private(set) var serial = 0
    private var counted: RecordPick?
    /// The place's memory, for a document that started without it.
    private var firstShow: RecordPick?
    private enum RefusedCall { case waiting, calling }
    // `end` stays armed through each retry, so no pick outlives `deadline`.
    private var refused: (serial: Int, id: String, deadline: DispatchTime, end: DispatchWorkItem, call: RefusedCall)?
    private var logged: Int?
    /// The serial of the last pick that ended.
    private var ended: Int?
    private var rootless = false
    private var opened = false
    private var refusalLogged = false
    private var recordQueued = false
    #if KIDO_VISUAL
    static var pickLimit: TimeInterval = 1
    static var fieldsLimit: TimeInterval = 1
    #else
    private static let pickLimit: TimeInterval = 1
    private static let fieldsLimit: TimeInterval = 1
    #endif
    private var serving = false
    private var ready = false
    private var stopped = false
    private var tasks: [ObjectIdentifier: Fetch] = [:]
    private var pending: [ObjectIdentifier] = []
    private var sockets: [Int: KoWebviewSocket] = [:]
    enum ComposerAction: Equatable {
        case focus, quote, prompt(record: String), promptQuote(record: String)
    }
    private(set) var composerAction: ComposerAction?
    private var generation = UUID().uuidString
    private var pendingDocument: PendingDocument? {
        if case .loading(_, let pending, _) = document { pending } else { nil }
    }
    private var ownsFocus: Bool {
        if let responder = window?.firstResponder as? NSView, responder.isDescendant(of: placeholder) { return true }
        return pane?.webviewFocused == true || window?.firstResponder === self
    }
    private var theme = ""
    private enum Reshow { case shown, unhidden, resizing(DispatchWorkItem) }
    private var reshow = Reshow.shown
    private var presentation: UUID?
    var interruptedPick: (() -> Void)? {
        didSet { presentation = nil }
    }
    var finished: Bool {
        guard case .loaded(_, .finished) = document else { return false }
        return !stopped
    }

    private static let afterPresentation = NSSelectorFromString("_doAfterNextPresentationUpdate:")

    var canPresentPick: Bool {
        #if KIDO_VISUAL
        if visualPresentation != nil { return true }
        #endif
        return browser.responds(to: Self.afterPresentation)
    }

    func presentPick(in host: NSWindow, done: @escaping (Bool) -> Void) {
        host.contentView?.layoutSubtreeIfNeeded()
        guard finished, window === host, !browser.isHiddenOrHasHiddenAncestor, !browser.bounds.isEmpty else { return done(false) }
        let document = generation, serial = serial, size = browser.safeAreaRect.size, token = UUID()
        presentation = token
        let completion: @MainActor (Bool) -> Void = { [weak self, weak host] success in
            guard let self, presentation == token else { return }
            presentation = nil
            host?.contentView?.layoutSubtreeIfNeeded()
            guard success, let host, window === host, finished, generation == document, self.serial == serial,
                  !browser.isHiddenOrHasHiddenAncestor, !browser.bounds.isEmpty else { return done(false) }
            if browser.safeAreaRect.size != size { return presentPick(in: host, done: done) }
            done(true)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { completion(false) }
        #if KIDO_VISUAL
        if let visualPresentation { return visualPresentation(completion) }
        #endif
        guard browser.responds(to: Self.afterPresentation) else { return completion(false) }
        let block: @convention(block) () -> Void = { MainActor.assumeIsolated { completion(true) } }
        _ = browser.perform(Self.afterPresentation, with: block)
    }

    func refusePick() {
        failDocument("The page did not show the selected record.")
    }

    #if KIDO_VISUAL
    var visualPresentation: ((@escaping @MainActor (Bool) -> Void) -> Void)?
    var visualFocus: ((Snapshot.Position) -> Void)?
    var visualAttended: Bool?
    var visualUncovered: ((Bool) -> Void)?
    var visualPreview: ((PreviewSource) -> Void)?
    var visualPreviewLimit = Upload.fileLimit
    var visualFeedScript: String?
    var visualFeedPath: String?
    private(set) var visualFeedBytes = 0
    private(set) var visualRejectedNavigations = 0
    private(set) var visualDocuments = 0
    #endif

    private final class Preview {
        struct File { let name: String; var data = Data() }
        let url: URL
        var file: File?
        init(url: URL) { self.url = url }
    }
    private final class Fetch {
        enum Target { case page(any WKURLSchemeTask), preview(Preview) }
        let target: Target
        var transfer: KoWebviewFetch?
        init(_ target: Target) { self.target = target }
        var request: URLRequest {
            switch target {
            case .page(let task):
                var request = task.request
                for name in (request.allHTTPHeaderFields ?? [:]).keys where name.lowercased().hasPrefix("kido-") { request.setValue(nil, forHTTPHeaderField: name) }
                return request
            case .preview(let preview): return URLRequest(url: preview.url)
            }
        }
    }

    struct RecordPick {
        let id: UUID
        let record: String
        let end: () -> Void
    }

    private(set) var answers: [PageAnswer] = []
    private var session: PageAnswer? { answers.first(where: \.isSession) }
    fileprivate var inspected: Bool { session != nil }

    var pageView: KoSchema.PageView {
        let document: KoSchema.PageDocument = switch document {
        case .waiting where !serving: .notServing
        case .waiting, .loading, .loaded(_, .committed): .loading
        case .loaded(_, .finished): .loaded
        case .failed(let reason): .failed(.init(reason: reason))
        }
        let size = browser.bounds.size
        return .init(dark: pane?.runtime.background.isDark == true, document: document, height: Int(size.height), paused: session?.paused == true, width: Int(size.width))
    }

    private func changed() { pane?.pageChanged() }

    func answer(_ ask: KoPageAsk, client: KoClient, over: @escaping (PageAnswer) -> Void) throws -> PageAnswer {
        // The server gave the view to a new session, so the old one is over there.
        if ask.kind.isSession { session?.end(.released) }
        let answer = try PageAnswer(ask, page: self, client: client, over: over)
        answers.append(answer)
        return answer
    }

    func answerEnded(_ answer: PageAnswer) {
        answers.removeAll { $0 === answer }
        if answer.isSession { pause.sessionEnded() }
        changed()
    }

    var resumable: Bool { pause.resumable }
    private var held: Bool { session?.paused == true || pause.ending }

    func pauseChanged() {
        // The user outranks the agent.
        if session?.paused == true, pause.userWaits { session?.end(.resumed) }
        pause.page(paused: session?.paused == true)
        changed()
    }

    // Runs `body` once the page runs; a pause ends first, as the user's Resume ends it.
    func whenRunning(_ body: @escaping () -> Void) {
        if pause.resumable { session?.end(.resumed) }
        pause.whenRunning(body)
    }

    private func showPause() {
        if pause.shielded { cancelMenu() }
        if !pause.shielded { inspector.release() }
        (browser as? WebviewBrowser)?.paused = pause.shielded
        if shield.isHidden == pause.shielded {
            // AppKit gives a drop to the front view that has the drop's type, so the shield has all of the browser's.
            shield.registerForDraggedTypes(browser.registeredDraggedTypes)
            shield.isHidden = !pause.shielded
        }
        shield.paper = pause.marked ? pane?.paperColor : nil
        var name = pause.marked ? session?.caller.flatMap { pane?.rowTitle($0) } ?? "ko" : nil
        #if KIDO_VISUAL
        if name != nil, let visualPausedBy { name = visualPausedBy }
        #endif
        pane?.showPaused(by: name)
    }

    #if KIDO_VISUAL
    private var visualPausedBy: String?
    var visualHoldsProbe = false
    func visualPause(by name: String) {
        visualPausedBy = name
        pause.visualMark(true)
    }
    func visualRun() {
        visualPausedBy = nil
        pause.visualMark(false)
    }
    var visualHeldMessages: Int { events.count { if case .socket = $0 { true } else { false } } }
    private(set) var visualDeliveries = 0
    #endif

    // A page that lives only for an inspection shows the user no record.
    var selectedRecord: ShownRecord? { presented ? selection : nil }
    private(set) var presented = false
    /// Of the last loaded page, while the user has it open. The pane's row can be behind it, and in a terminal pane it does not follow.
    var location: String? { presented ? pageLocation : nil }
    private var pageLocation: String?

    // The first show does for the user what the load for an inspection left out.
    func present(_ shown: Bool) {
        guard shown != presented else { return }
        // A document that exists can have started without the memory.
        let wanted: String? = switch document {
        case .loading, .loaded: shown && pane?.recordPick() == nil ? pane?.wantedRecord() : nil
        case .waiting, .failed: nil
        }
        if shown, !opened {
            opened = true
            // A page that no user saw and that has no document now: its selection is not the user's.
            switch document {
            case .waiting, .failed:
                keepFields()
                selection = nil
            case .loading, .loaded: break
            }
        }
        if !shown { cancelMenu() }
        presented = shown
        if let selection {
            if presented { pane?.recordSelected(selection.id) }
            queueRecordChange()
        }
        if pageLocation != nil { pane?.pageMoved() }
        reportLocation()
        guard let wanted, wanted != selection?.id else { return }
        let pick = RecordPick(id: UUID(), record: wanted, end: {})
        firstShow = pick
        if case .loaded(_, .finished) = document { callPick(serial: serial(of: pick), id: wanted) }
        else { installScripts() }
    }

    private var pick: RecordPick? { pane?.recordPick() ?? firstShow }

    private func serial(of pick: RecordPick) -> Int {
        if pick.id != firstShow?.id { firstShow = nil }
        if counted?.id != pick.id {
            serial += 1
            counted = pick
        }
        return serial
    }

    // The record that a document starts in.
    private func seed() -> String? {
        if let pick {
            _ = serial(of: pick)
            return pick.record
        }
        guard presented else { return nil }
        return selection?.id ?? pane?.wantedRecord()
    }

    private func takeSeed() {
        if pick == nil, selection == nil, let id = seed() { setSelection(ShownRecord(id: id)) }
    }

    private func setSelection(_ next: ShownRecord?) {
        guard next != selection else { return }
        selection = next
        guard presented else { return }
        if let next { pane?.recordSelected(next.id) }
        pane?.pageMoved()
        queueRecordChange()
    }

    private func queueRecordChange() {
        guard !recordQueued else { return }
        recordQueued = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            recordQueued = false
            pane?.recordChanged()
        }
    }

    private func keepFields() {
        oldFields = false
        fieldsEnd?.cancel()
        fieldsEnd = nil
    }

    private func dropOldFields() {
        guard oldFields, let selection else { return }
        keepFields()
        setSelection(ShownRecord(id: selection.id))
    }

    // The fields of a gone document do not outlive the root record that they were under.
    func modelChanged(rooted: Bool) {
        rootless = !rooted
        if rootless { dropOldFields() }
    }

    private func refuseRecord() {
        guard !refusalLogged, let pane else { return }
        refusalLogged = true
        note("webview record refused pane=\(pane.pane)")
    }

    func receive(after: Int, selected json: String?) {
        defer { retryPick() }
        let held = pick
        if let held, after < serial(of: held) { return }
        let next = json.flatMap(ShownRecord.init(json:))
        if json != nil, next == nil { return refuseRecord() }
        keepFields()
        setSelection(next)
        if let held, after == serial { end(held) }
    }

    private func end(_ pick: RecordPick) {
        dropRefused()
        ended = serial
        if firstShow?.id == pick.id { firstShow = nil }
        pick.end()
    }

    private func dropRefused() {
        refused?.end.cancel()
        refused = nil
    }

    private func callPick(serial: Int, id: String) {
        guard let pane, !stopped else { return }
        let generation = generation
        if logged != serial {
            logged = serial
            note("webview record pick pane=\(pane.pane) record=\(id) serial=\(serial)")
        }
        browser.callAsyncJavaScript("return JSON.stringify(await window.__koPick(generation, serial, id))",
                                    arguments: ["generation": generation, "serial": serial, "id": id], in: nil, in: .page) { [weak self] result in
            guard let self, !stopped, generation == self.generation, serial == self.serial else { return }
            switch result {
            case .success(let value): picked(value as? String)
            case .failure(let error): pickFailed(serial: serial, id: id, error: error)
            }
        }
    }

    private func picked(_ json: String?) {
        let next = json.flatMap(ShownRecord.init(json:))
        if json != nil, next == nil { refuseRecord() }
        // A document that holds only the id keeps the old fields until `fieldsEnd`.
        if !oldFields || next != selection.map({ ShownRecord(id: $0.id) }) {
            keepFields()
            setSelection(next)
        }
        dropRefused()
        if let counted { end(counted) }
    }

    private func pickFailed(serial: Int, id: String, error: any Error) {
        // With no finished document the finish calls again.
        guard case .loaded(_, .finished) = document, serial != ended, let pane else { return }
        // WebKit gives its refusal for a paused page the code of an exception; only the message differs.
        let thrown = (error as NSError).userInfo["WKJavaScriptExceptionMessage"] as? String
        // The page's own answer: it runs, and it gave no record.
        if (error as? WKError)?.code == .javaScriptExceptionOccurred, thrown != "Cannot execute JavaScript in this document" {
            note("webview record pick no answer pane=\(pane.pane) record=\(id)")
            if let counted { end(counted) }
            return
        }
        if refused?.serial == serial {
            refused?.call = .waiting
            return
        }
        refused?.end.cancel()
        let deadline = DispatchTime.now() + Self.pickLimit
        let limit = DispatchWorkItem { [weak self] in
            guard let self, !stopped, serial == self.serial else { return }
            note("webview record pick not delivered pane=\(pane.pane) record=\(id)")
            if let counted { end(counted) }
        }
        refused = (serial, id, deadline, limit, .waiting)
        DispatchQueue.main.asyncAfter(deadline: deadline, execute: limit)
    }

    private func retryPick() {
        guard !held, let refused, refused.call == .waiting, refused.serial == serial, .now() < refused.deadline else { return }
        self.refused?.call = .calling
        callPick(serial: refused.serial, id: refused.id)
    }

    private func reportLocation() {
        guard presented, locationReport == nil, case .page? = pane?.paneContent else { return }
        let report = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.locationReport = nil
                guard !self.stopped, let pane = self.pane, self.allowed(self.browser.url), let url = self.browser.url else { return }
                try? self.client?.page(pane: pane.pane, url: url)
            }
        }
        locationReport = report
        DispatchQueue.main.async(execute: report)
    }

    private var locationObservation: NSKeyValueObservation?
    private var locationReport: DispatchWorkItem?

    init(pane: PaneView, client: KoClient, dataStore: WKWebsiteDataStore) {
        self.pane = pane
        self.client = client
        let bridge = WebviewBridge()
        self.bridge = bridge
        let config = WKWebViewConfiguration()
        config.websiteDataStore = dataStore
        config.writingToolsBehavior = .none
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.mediaTypesRequiringUserActionForPlayback = .all
        PageInspector.prepare(config)
        // WebKit asks macOS for the microphone before it asks our delegate, since the app has a microphone text for the voice chat.
        if config.preferences.responds(to: NSSelectorFromString("_setMediaDevicesEnabled:")) { config.preferences.setValue(false, forKey: "mediaDevicesEnabled") }
        config.setURLSchemeHandler(bridge, forURLScheme: "ko")
        config.userContentController.add(bridge, contentWorld: .page, name: "koSocket")
        config.userContentController.add(bridge, contentWorld: .page, name: "koPreview")
        config.userContentController.add(bridge, contentWorld: .page, name: "koFocus")
        config.userContentController.add(bridge, contentWorld: .page, name: "koSelect")
        config.userContentController.add(bridge, contentWorld: .page, name: "koComposer")
        config.userContentController.addScriptMessageHandler(bridge, contentWorld: Self.menuWorld, name: "koMenu")
        browser = WebviewBrowser(frame: .zero, configuration: config)
        inspector = PageInspector(browser)
        super.init(frame: .zero)
        // WebKit's base background overwrites the layer colour before the page paints.
        browser.setValue(false, forKey: "drawsBackground")
        bridge.owner = self
        wantsLayer = true
        browser.navigationDelegate = self
        locationObservation = browser.observe(\.url, options: [.new]) { [weak self] _, _ in
            MainActor.assumeIsolated {
                guard let self, !self.stopped else { return }
                if case .loaded(_, .finished) = self.document, !self.browser.isLoading { self.readLocation() }
                self.reportLocation()
            }
        }
        browser.uiDelegate = self
        browser.allowsLinkPreview = false
        addSubview(browser)
        addSubview(shield)
        placeholder.isHidden = true
        placeholder.action = { [weak self] in self?.reload() }
        addSubview(placeholder)
        theme = themeScript()
        installScripts()
        updateLoadingDeadline()
        updateTheme()
        NotificationCenter.default.addObserver(self, selector: #selector(updateTheme), name: NSColor.systemColorsDidChangeNotification, object: nil)
        for name in [NSWindow.didResignKeyNotification, NSWindow.didBecomeKeyNotification, NSApplication.didResignActiveNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(menuFocusChanged(_:)), name: name, object: nil)
        }
        if let rules = Self.rules {
            config.userContentController.add(rules)
            ready = true
        } else {
            Self.ruleWaiters.append { [weak self] list in
                guard let self, !stopped else { return }
                guard let list else {
                    document = .failed("The page could not start.")
                    return
                }
                config.userContentController.add(list)
                ready = true
                load()
            }
            guard Self.ruleWaiters.count == 1 else { return }
            let rules = "[" + ["http", "https", "ws", "wss", "file", "data", "blob"].map { scheme in
                let document = ["data", "blob"].contains(scheme) ? #", "resource-type":["document"]"# : ""
                return #"{"trigger":{"url-filter":"^"# + scheme + #":"# + "\"" + document + #"},"action":{"type":"block"}}"#
            }.joined(separator: ",") + "]"
            WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "ko-webview", encodedContentRuleList: rules) { list, _ in
                Self.rules = list
                let waiting = Self.ruleWaiters
                Self.ruleWaiters = []
                waiting.forEach { $0(list) }
            }
        }
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
    override var nextResponder: NSResponder? {
        get { if let pane { pane } else { super.nextResponder } }
        set { super.nextResponder = newValue }
    }
    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }
    override func becomeFirstResponder() -> Bool {
        switch document {
        case .waiting(.retained), .loading(_, _, .retained), .loaded: return window?.makeFirstResponder(browser) == true
        case .loading:
            if case .terminal? = pane?.paneContent { return window?.makeFirstResponder(browser) == true }
            return super.becomeFirstResponder()
        case .waiting, .failed: return super.becomeFirstResponder()
        }
    }
    override func viewDidUnhide() {
        super.viewDidUnhide()
        if case .shown = reshow { reshow = .unhidden }
        needsLayout = true
    }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        if newWindow !== window { cancelMenu() }
        super.viewWillMove(toWindow: newWindow)
    }

    override func viewDidHide() {
        super.viewDidHide()
        cancelMenu()
        interruptedPick?()
        uncover()
    }

    private func uncover(signalled: Bool = false) {
        defer { reshow = .shown }
        guard case .resizing(let timeout) = reshow else { return }
        timeout.cancel()
        browser.alphaValue = 1
        #if KIDO_VISUAL
        visualUncovered?(signalled)
        #endif
    }

    override func layout() {
        super.layout()
        let resized = browser.frame.size != bounds.size
        browser.frame = bounds
        shield.frame = bounds
        if resized { changed() }
        switch reshow {
        case .shown: break
        case .unhidden, .resizing:
            if interruptedPick != nil { uncover() }
            else if serving, resized { waitForResize(limit: 0.5) }
            else if case .unhidden = reshow { reshow = .shown }
        }
        placeholder.frame = bounds
    }

    private func waitForResize(limit: TimeInterval) {
        if case .resizing(let old) = reshow { old.cancel() }
        let timeout = DispatchWorkItem { [weak self] in self?.uncover() }
        reshow = .resizing(timeout)
        browser.alphaValue = 0
        DispatchQueue.main.asyncAfter(deadline: .now() + limit, execute: timeout)
        let script = "const deadline = Date.now() + limit; const matches = () => Math.abs(innerWidth - width) <= 1 && Math.abs(innerHeight - height) <= 1; while (!matches() && Date.now() < deadline) await new Promise(done => setTimeout(done, 16)); if (!matches()) return false; await new Promise(done => { requestAnimationFrame(() => requestAnimationFrame(done)); setTimeout(done, 50) }); return true"
        let size = browser.safeAreaRect.size
        browser.callAsyncJavaScript(script, arguments: ["width": size.width, "height": size.height, "limit": limit * 1000], in: nil, in: .page) { [weak self] result in
            guard let self, case .resizing(let current) = reshow, current === timeout, case .success(let matched) = result, matched as? Bool == true else { return }
            uncover(signalled: true)
        }
    }

    func update(path: String, serving: Bool) {
        let pathChanged = page != path
        let changed: Bool
        switch pane?.paneContent {
        case .page?: changed = page == nil || self.serving != serving
        default: changed = pathChanged || self.serving != serving
        }
        let transferFocus = self.serving != serving && ownsFocus
        page = path
        self.serving = serving
        if transferFocus, !serving, case .terminal? = pane?.paneContent { window?.makeFirstResponder(self) }
        if changed {
            let loading: Loading
            if !serving, case .page? = pane?.paneContent, case .loaded = document { loading = .retained }
            else { loading = document.loading ?? .blank }
            proposed = nil
            document = .waiting(loading)
            browser.stopLoading()
            load()
        }
        if transferFocus, serving, case .terminal? = pane?.paneContent { _ = becomeFirstResponder() }
    }

    private func load() {
        guard ready, !stopped, serving, let pane, let page,
              let url = URL(string: "ko://\(pane.pane)\(page)") else { return }
        takeSeed()
        installScripts()
        browser.load(URLRequest(url: url))
    }

    func reload() { load() }

    #if KIDO_VISUAL
    func visualWaitForDocument() {
        browser.stopLoading()
        proposed = nil
        document = .waiting(.blank)
        updateLoadingDeadline()
    }
    #endif

    private func renderDocument() {
        let focused = ownsFocus
        switch document {
        case .waiting(.retained), .loading(_, _, .retained):
            renderBrowser(focused: false)
        case .loaded:
            renderBrowser(focused: focused)
        case .waiting(let loading), .loading(_, _, let loading):
            if case .loading = document, case .terminal? = pane?.paneContent { renderBrowser(focused: focused) }
            else {
                let state: PagePlaceholder.State = if case .spinner = loading { .spinning } else { .blank }
                placeholder.isHidden = false
                if let pane { placeholder.update(state, title: pane.pageTitle(), background: pane.paperColor) }
                browser.isHidden = true
                if focused { window?.makeFirstResponder(self) }
            }
        case .failed(let message):
            placeholder.isHidden = false
            if let pane { placeholder.update(.failed(message), title: pane.pageTitle(), background: pane.paperColor) }
            browser.isHidden = true
            if focused { window?.makeFirstResponder(self) }
        }
        needsLayout = true
    }

    private func renderBrowser(focused: Bool) {
        browser.isHidden = false
        if focused { window?.makeFirstResponder(browser) }
        placeholder.cancel()
        placeholder.isHidden = true
    }

    private func updateLoadingDeadline() {
        loadingDeadline?.cancel()
        loadingDeadline = nil
        switch document.loading {
        case .blank?, .retained?:
            let deadline = DispatchWorkItem { [weak self] in
                guard let self, !stopped else { return }
                switch document {
                case .waiting: document = .waiting(.spinner)
                case .loading(let url, let pending, _): document = .loading(url, pending, .spinner)
                case .loaded, .failed: break
                }
            }
            loadingDeadline = deadline
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(400), execute: deadline)
        case .spinner?, nil: break
        }
    }

    private func failDocument(_ message: String) {
        proposed = nil
        document = .failed(message)
        installScripts()
    }

    func close() {
        guard !stopped else { return }
        answers.forEach { $0.end(.released) }
        pause.close()
        interruptedPick?()
        stopped = true
        cancelMenu()
        keepFields()
        dropRefused()
        firstShow = nil
        if selection != nil {
            selection = nil
            pane?.recordChanged()
        }
        locationObservation?.invalidate()
        locationObservation = nil
        locationReport?.cancel()
        locationReport = nil
        loadingDeadline?.cancel()
        loadingDeadline = nil
        placeholder.cancel()
        uncover()
        NotificationCenter.default.removeObserver(self)
        browser.stopLoading()
        for fetch in tasks.values { fetch.transfer?.cancel() }
        tasks = [:]
        pending = []
        dropSockets()
        bridge.owner = nil
        browser.configuration.userContentController.removeScriptMessageHandler(forName: "koSocket", contentWorld: .page)
        browser.configuration.userContentController.removeScriptMessageHandler(forName: "koPreview", contentWorld: .page)
        browser.configuration.userContentController.removeScriptMessageHandler(forName: "koFocus", contentWorld: .page)
        browser.configuration.userContentController.removeScriptMessageHandler(forName: "koSelect", contentWorld: .page)
        browser.configuration.userContentController.removeScriptMessageHandler(forName: "koComposer", contentWorld: .page)
        browser.configuration.userContentController.removeScriptMessageHandler(forName: "koMenu", contentWorld: Self.menuWorld)
        browser.navigationDelegate = nil
        browser.uiDelegate = nil
        browser.removeFromSuperview()
        removeFromSuperview()
    }

    private func allowed(_ url: URL?) -> Bool {
        guard let url, let pane else { return false }
        return url.scheme == "ko" && url.host == pane.pane.description && url.port == nil && url.user == nil && url.password == nil
    }

    private static let maxActiveFetches = 6
    private static let maxPendingFetches = 64

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard !stopped, allowed(task.request.url) else {
            task.didFailWithError(URLError(.noPermissionsToReadFile))
            return
        }
        guard pending.count < Self.maxPendingFetches else {
            task.didFailWithError(URLError(.resourceUnavailable))
            return
        }
        let id = ObjectIdentifier(task)
        tasks[id] = Fetch(.page(task))
        pending.append(id)
        drain()
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {
        let id = ObjectIdentifier(task)
        tasks.removeValue(forKey: id)?.transfer?.cancel()
        pending.removeAll { $0 == id }
        drain()
    }

    private func failPreview(_ reason: String) {
        (pane?.window?.delegate as? WindowOwner)?.notices.show("Kido could not preview the file", reason)
    }

    private func finish(_ fetch: Fetch, _ result: Result<Void, Error>) {
        let id: ObjectIdentifier
        switch fetch.target { case .page(let task): id = ObjectIdentifier(task); case .preview(let preview): id = ObjectIdentifier(preview) }
        guard tasks.removeValue(forKey: id) != nil else { return }
        fetch.transfer?.cancel()
        pending.removeAll { $0 == id }
        switch fetch.target {
        case .page(let task):
            switch result { case .success: task.didFinish(); case .failure(let error): task.didFailWithError(error) }
        case .preview(let preview):
            if case .success = result, let file = preview.file {
                #if KIDO_VISUAL
                if let visualPreview { visualPreview(.file(file.data, name: file.name)); drain(); return }
                #endif
                ImagePreview.shared.show(.file(file.data, name: file.name))
            } else if case .failure(let error) = result, (error as? URLError)?.code == .dataLengthExceedsMaximum {
                failPreview("The file is over 64 MB")
            } else { failPreview("The file could not be loaded.") }
        }
        drain()
    }

    private func drain() {
        var active = tasks.values.filter { $0.transfer != nil }.count
        var consumed = 0
        while active < Self.maxActiveFetches, consumed < pending.count {
            let id = pending[consumed]
            consumed += 1
            guard let fetch = tasks[id], let pane, let client else { continue }
            do {
                fetch.transfer = try KoWebviewFetch(client: client, pane: pane.pane, request: fetch.request, response: { [weak self, weak fetch] status, headers in
                    guard let self, let fetch, tasks[id] === fetch else { return }
                    switch fetch.target {
                    case .page(let task):
                        // WebKit gives navigation policy a URLResponse without the custom scheme's HTTP status.
                        if case .loading(let url, _, _) = document, task.request.url == url, !(200..<300).contains(status) {
                            finish(fetch, .failure(DocumentError.http(Int(status))))
                            return
                        }
                        task.didReceive(HTTPURLResponse(url: task.request.url!, statusCode: Int(status), httpVersion: "HTTP/1.1", headerFields: headers)!)
                    case .preview(let preview):
                        guard status == 200 else { finish(fetch, .failure(URLError(.badServerResponse))); return }
                        let disposition = headers.first { $0.key.lowercased() == "content-disposition" }?.value ?? ""
                        let name = disposition.range(of: "filename*=UTF-8''", options: .caseInsensitive).flatMap { String(disposition[$0.upperBound...].prefix { $0 != ";" }).removingPercentEncoding } ?? "preview"
                        preview.file = Preview.File(name: name)
                    }
                }, body: { [weak self, weak fetch] data in
                    guard let self, let fetch, tasks[id] === fetch else { return }
                    switch fetch.target {
                    case .page(let task):
                        task.didReceive(data)
                        #if KIDO_VISUAL
                        if task.request.url?.path == visualFeedPath { visualFeedBytes += data.count }
                        #endif
                    case .preview(let preview):
                        var limit = Upload.fileLimit
                        #if KIDO_VISUAL
                        limit = visualPreviewLimit
                        #endif
                        guard let count = preview.file?.data.count, data.count <= limit - count else { finish(fetch, .failure(URLError(.dataLengthExceedsMaximum))); return }
                        preview.file?.data.append(data)
                    }
                }, end: { [weak self, weak fetch] result in
                    guard let self, let fetch else { return }
                    finish(fetch, result)
                })
                active += 1
            } catch {
                tasks.removeValue(forKey: id)
                switch fetch.target {
                case .page(let task): task.didFailWithError(error)
                case .preview: failPreview("The file could not be loaded.")
                }
            }
        }
        pending.removeFirst(consumed)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard case .loaded(let active, .committed) = document, active === navigation else { return }
        document = .loaded(active, .finished)
        readLocation()
        if oldFields {
            let limit = DispatchWorkItem { [weak self] in
                guard let self, !stopped else { return }
                dropOldFields()
            }
            fieldsEnd = limit
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.fieldsLimit, execute: limit)
        }
        if let id = seed() { callPick(serial: serial, id: id) }
        #if KIDO_VISUAL
        visualDocuments += 1
        #endif
    }

    private func readLocation() {
        guard let url = browser.url, allowed(url) else { return }
        pageLocation = url.absoluteString
        if presented { pane?.pageMoved() }
    }

    func applyRecordPick(_ pick: RecordPick) {
        guard !stopped else { return }
        let serial = serial(of: pick)
        guard finished else { return installScripts() }
        if interruptedPick != nil { uncover() }
        whenRunning { [weak self] in
            guard let self, serial == self.serial else { return }
            callPick(serial: serial, id: pick.record)
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard !stopped else { return }
        dropRefused()
        dropSockets()
        proposed = nil
        document = .waiting(.retained)
        load()
        // The load starts the page's next process, and WebKit closes an inspector only with one.
        session?.end(.processEnded)
        inspector.processEnded()
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        guard let navigation, serving, !stopped, let url = proposed else { return }
        proposed = nil
        document = .loading(url, PendingDocument(navigation: navigation, generation: UUID().uuidString), document.loading ?? .blank)
        for (id, fetch) in tasks {
            if case .page = fetch.target { continue }
            tasks.removeValue(forKey: id); pending.removeAll { $0 == id }; fetch.transfer?.cancel()
        }
        takeSeed()
        installScripts()
        drain()
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        guard let pendingDocument, pendingDocument.navigation === navigation else { return }
        generation = pendingDocument.generation
        keepFields()
        if case .supplied = selection { oldFields = true }
        if rootless { dropOldFields() }
        dropRefused()
        refusalLogged = false
        composerAction = nil
        document = .loaded(pendingDocument.navigation, .committed)
        inspector.documentCommitted()
        if ownsFocus { window?.makeFirstResponder(browser) }
        // The page can have committed with the user scripts of the theme before.
        let themeWaits = events.contains(where: \.isTheme)
        dropSockets()
        if themeWaits { run(.theme) }
    }

    private func dropSockets() {
        for socket in sockets.values { socket.cancel() }
        sockets = [:]
        events = []
        delivering = 0
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        navigationFailed(navigation, error: error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        navigationFailed(navigation, error: error)
    }

    private func navigationFailed(_ navigation: WKNavigation?, error: Error) {
        switch document {
        case .loading:
            guard pendingDocument?.navigation === navigation else { return }
        case .loaded(let active, _):
            guard active === navigation else { return }
        case .waiting, .failed: return
        }
        failDocument("The page could not be loaded. \(error.localizedDescription)")
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        if allowed(action.request.url), action.targetFrame != nil, !action.shouldPerformDownload {
            if action.targetFrame?.isMainFrame == true, let url = action.request.url { proposed = url }
            decisionHandler(.allow)
        } else {
            #if KIDO_VISUAL
            visualRejectedNavigations += 1
            #endif
            // WebKit reports button 1 for a trusted left click and 0 for a script click.
            if action.navigationType == .linkActivated, action.buttonNumber == 1, let url = action.request.url {
                pane?.onURL(url.absoluteString)
            }
            decisionHandler(.cancel)
        }
    }
    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping @MainActor @Sendable (WKNavigationResponsePolicy) -> Void) {
        let accepted = allowed(response.response.url) && response.canShowMIMEType
        if !accepted, response.isForMainFrame {
            failDocument("The page could not be displayed.")
            #if KIDO_VISUAL
            visualRejectedNavigations += 1
            #endif
        }
        decisionHandler(accepted ? .allow : .cancel)
    }
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? { nil }
    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable () -> Void) { completionHandler() }
    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable (Bool) -> Void) { completionHandler(false) }
    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable (String?) -> Void) { completionHandler(nil) }
    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping @MainActor @Sendable (WKPermissionDecision) -> Void) { decisionHandler(.deny) }
    func webView(_ webView: WKWebView, requestGeolocationPermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, decisionHandler: @escaping @MainActor @Sendable (WKPermissionDecision) -> Void) { decisionHandler(.deny) }

    enum FindAnswer: Equatable { case missing, failed, cancelled, answered(index: Int, count: Int, loading: Bool) }

    // A koa page finds in its model, mounts the match and collapses the selection at it; any other page has no hook.
    func prepareFind(_ text: String, backwards: Bool, done: @escaping (FindAnswer) -> Void) {
        let script = "return typeof window.__koFind === 'function' ? await window.__koFind(query, backwards) : null"
        browser.callAsyncJavaScript(script, arguments: ["query": text, "backwards": backwards], in: nil, in: .page) { result in
            switch result {
            case .failure: done(.failed)
            case .success(let value):
                guard let answer = value as? [String: Any] else { done(.missing); return }
                if answer["cancelled"] as? Bool == true { done(.cancelled); return }
                guard let index = answer["index"] as? Int, let count = answer["count"] as? Int, let loading = answer["loading"] as? Bool else { done(.failed); return }
                done(.answered(index: index, count: count, loading: loading))
            }
        }
    }

    func quoteSelection(prompt: @escaping (String, String?) -> Void) {
        let document = generation
        browser.evaluateJavaScript("window.__koQuoteSelection&&window.__koQuoteSelection()") { [weak self] result, _ in
            guard let self, !stopped, pendingDocument == nil, generation == document,
                  let value = result as? [String: String], let record = value["record"] else { return }
            prompt(record, value["quote"])
        }
    }

    func cancelFind() { browser.evaluateJavaScript("window.__koFindCancel&&window.__koFindCancel()", completionHandler: nil) }

    func find(_ text: String, backwards: Bool = false, done: @escaping (Bool) -> Void) {
        let config = WKFindConfiguration()
        config.backwards = backwards
        config.wraps = true
        browser.find(text, configuration: config) { done($0.matchFound) }
    }

    private func installScripts() {
        let controller = browser.configuration.userContentController
        controller.removeAllUserScripts()
        #if KIDO_VISUAL
        controller.addUserScript(WKUserScript(source: "window.__koNativeWebSocket=window.WebSocket", injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .page))
        if let visualFeedScript { controller.addUserScript(WKUserScript(source: visualFeedScript, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .page)) }
        #endif
        func current(_ source: String) -> String {
            source.replacingOccurrences(of: "__KO_DOCUMENT__", with: pendingDocument?.generation ?? generation)
        }
        controller.addUserScript(WKUserScript(source: current(Self.socketScript), injectionTime: .atDocumentStart, forMainFrameOnly: false, in: .page))
        controller.addUserScript(WKUserScript(source: themeScript(), injectionTime: .atDocumentStart, forMainFrameOnly: false, in: .page))
        controller.addUserScript(WKUserScript(source: current(Self.menuScript), injectionTime: .atDocumentStart, forMainFrameOnly: true, in: Self.menuWorld))
        controller.addUserScript(WKUserScript(source: Self.pageMenuScript, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .page))
        let start = seed().map { String(decoding: try! JSONEncoder().encode($0), as: UTF8.self) } ?? "null"
        // The seed goes in last, because an id can read as another placeholder.
        let script = current(Self.selectionScript)
            .replacingOccurrences(of: "__KO_SERIAL__", with: String(serial)).replacingOccurrences(of: "__KO_SEED__", with: start)
        controller.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .page))
    }

    @objc func updateTheme() {
        guard let pane else { return }
        browser.appearance = NSAppearance(named: pane.runtime.background.isDark ? .darkAqua : .aqua)
        browser.underPageBackgroundColor = pane.paperColor
        layer?.backgroundColor = pane.paperColor.cgColor
        renderDocument()
        browser.isInspectable = pane.runtime.values.webview.inspector
        showPause()
        let next = themeScript()
        guard next != theme else { return }
        theme = next
        installScripts()
        changed()
        if !events.dropFirst(delivering).contains(where: \.isTheme) { run(.theme) }
    }

    private func themeScript() -> String {
        pane.map(WebviewTheme.script) ?? ""
    }

    private func attended(_ window: NSWindow) -> Bool {
        #if KIDO_VISUAL
        if let visualAttended { return visualAttended }
        #endif
        return window.isKeyWindow && window.firstResponder === browser
    }

    private func focusPane(_ data: [String: Any]) {
        guard pendingDocument == nil, let raw = data["pane"] as? String, let id = PaneID(ko: raw),
              let window, attended(window),
              let owner = window.delegate as? WindowOwner else { return }
        let record = (data["record"] as? String).flatMap(ShownRecord.init(checking:))
        guard data["record"] == nil || record != nil else { return }
        guard let target = owner.projection.placements[id] else { owner.jumpWhenPlaced(id, record: record); return }
        #if KIDO_VISUAL
        if let visualFocus { visualFocus(target); return }
        #endif
        owner.jump(to: target, record: record)
    }

    private func preview(_ data: [String: Any]) {
        guard pendingDocument == nil, let raw = data["url"] as? String, let url = URL(string: raw), allowed(url),
              let window, window.isKeyWindow, window.firstResponder === browser,
              !tasks.values.contains(where: { if case .preview = $0.target { true } else { false } }),
              pending.count < Self.maxPendingFetches else { return }
        let preview = Preview(url: url), id = ObjectIdentifier(preview)
        tasks[id] = Fetch(.preview(preview)); pending.append(id); drain()
    }

    private enum SocketAction: String { case open, send, close, buffer, abort }

    private func dispatch(_ id: Int, generation: String, _ event: [String: Any]) {
        guard generation == self.generation, !stopped else { return }
        let bytes = (event["data"] as? String).map { $0.utf8.count / 4 * 3 } ?? 0
        run(.socket(id, script: socketEvent(id, event), bytes: bytes))
        guard held else { return }
        let own = events.compactMap { if case .socket(id, _, let bytes) = $0 { bytes } else { nil } }
        guard own.count > Self.maxHeldEvents || own.reduce(0, +) > Self.maxHeldBytes else { return }
        sockets.removeValue(forKey: id)?.cancel()
        events = events.prefix(delivering) + events.dropFirst(delivering).filter { if case .socket(id, _, _) = $0 { false } else { true } }
        run(.socket(id, script: socketEvent(id, ["type": "close", "code": 1006, "reason": "Receive queue full", "clean": false]), bytes: 0))
    }

    private func socketEvent(_ id: Int, _ event: [String: Any]) -> String {
        "window.__koSocketEvent('\(generation)',\(id),\(String(decoding: try! JSONSerialization.data(withJSONObject: event), as: UTF8.self)))"
    }

    // The app's own scripts for the page, in order. WebKit refuses a script in a pause.
    private enum PageEvent {
        case theme, socket(Int, script: String, bytes: Int)
        var isTheme: Bool { if case .theme = self { true } else { false } }
    }
    private static let maxHeldEvents = 256
    private static let maxHeldBytes = 1 << 20
    private var events: [PageEvent] = []
    private var delivering = 0

    private func script(_ event: PageEvent) -> String {
        switch event {
        case .theme: theme + ";window.dispatchEvent(new Event('ko-theme'))"
        case .socket(_, let script, _): script
        }
    }

    private func run(_ event: PageEvent) {
        guard inspected || held || !events.isEmpty else { return browser.evaluateJavaScript(script(event), completionHandler: nil) }
        events.append(event)
        deliver()
    }

    // Each event's own error stays in its try, so a failed script means a paused page that ran none of them.
    private func deliver() {
        guard delivering == 0, !events.isEmpty, !stopped, !held else { return }
        delivering = events.count
        #if KIDO_VISUAL
        visualDeliveries += 1
        #endif
        let generation = generation
        browser.evaluateJavaScript(events.map { "try{\(script($0))}catch(e){reportError(e)}" }.joined(separator: "\n") + "\n0") { [weak self] _, error in
            guard let self, generation == self.generation else { return }
            if error == nil { events.removeFirst(delivering) }
            delivering = 0
            if error == nil { return deliver() }
            // With no document there is no page to wait for, and the next commit drops the queue.
            guard case .loaded = document else { return }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in self?.deliver() }
        }
    }

    private func currentBody(_ message: WKScriptMessage) -> [String: Any]? {
        guard !stopped, message.webView === browser, message.frameInfo.isMainFrame, allowed(message.frameInfo.request.url),
              let data = message.body as? [String: Any], data["document"] as? String == generation else { return nil }
        return data
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let data = currentBody(message) else { return }
        if message.name == "koPreview" { preview(data); return }
        if message.name == "koFocus" { focusPane(data); return }
        if message.name == "koSelect" {
            guard let after = data["after"] as? Int, data["selected"] is String || data["selected"] is NSNull else { return }
            receive(after: after, selected: data["selected"] as? String)
            return
        }
        if message.name == "koComposer" {
            guard pendingDocument == nil, let value = data["state"] as? [String: String], let type = value["type"] else { return }
            switch type {
            case "focus": composerAction = .focus
            case "quote": composerAction = .quote
            case "prompt": if let record = value["record"] { composerAction = .prompt(record: record) }
            case "prompt_quote": if let record = value["record"] { composerAction = .promptQuote(record: record) }
            default: break
            }
            return
        }
        guard message.name == "koSocket", let id = data["id"] as? Int, id >= 0, let rawAction = data["action"] as? String, let action = SocketAction(rawValue: rawAction) else { return }
        let generation = generation
        switch action {
        case .open:
            guard sockets[id] == nil, sockets.count < 16, let raw = data["url"] as? String,
                  let url = URL(string: raw), allowed(url), let client, let pane else {
                dispatch(id, generation: generation, ["type": "close", "code": 1006, "reason": "Refused", "clean": false]); return
            }
            do {
                sockets[id] = try KoWebviewSocket(client: client, pane: pane.pane, url: url, opened: { [weak self] in
                    self?.dispatch(id, generation: generation, ["type": "open"])
                }, message: { [weak self] body, binary in
                    self?.dispatch(id, generation: generation, ["type": "message", "data": body.base64EncodedString(), "binary": binary])
                }, ended: { [weak self] code, reason, clean in
                    guard let self, generation == self.generation else { return }
                    sockets.removeValue(forKey: id)
                    dispatch(id, generation: generation, ["type": "close", "code": Int(code), "reason": reason, "clean": clean])
                })
            } catch {
                dispatch(id, generation: generation, ["type": "close", "code": 1006, "reason": "Connection failed", "clean": false])
            }
        case .send:
            guard let socket = sockets[id], let raw = data["data"] as? String,
                  let body = Data(base64Encoded: raw), body.count <= 65536,
                  let binary = data["binary"] as? Bool else { return }
            do {
                try socket.send(body, binary: binary)
                dispatch(id, generation: generation, ["type": "buffer", "amount": socket.bufferedAmount, "sent": body.count, "ack": true])
            } catch {
                socket.cancel()
                sockets.removeValue(forKey: id)
                dispatch(id, generation: generation, ["type": "close", "code": 1006, "reason": "Connection failed", "clean": false])
            }
        case .close:
            guard let socket = sockets[id], let code = data["code"] as? UInt16,
                  let reason = data["reason"] as? String else { return }
            do {
                try socket.close(code: code, reason: reason)
            } catch {
                socket.cancel()
                sockets.removeValue(forKey: id)
                dispatch(id, generation: generation, ["type": "close", "code": 1006, "reason": "Connection failed", "clean": false])
            }
        case .abort:
            sockets.removeValue(forKey: id)?.cancel()
        case .buffer:
            guard let socket = sockets[id] else { return }
            dispatch(id, generation: generation, ["type": "buffer", "amount": socket.bufferedAmount, "sent": 0])
        }
    }

    private static let menuWorld = WKContentWorld.world(name: "koMenu")
    private enum MenuState { case pressed(NSEvent, token: String, monitor: Any), tracking(PageMenu) }
    private var menuState: MenuState?
    private static weak var tracking: PageMenu?

    private func acceptsMenu(_ event: NSEvent) -> Bool {
        guard case .loaded(_, .finished) = document, let window, window === event.window, window.isKeyWindow, window.isVisible else { return false }
        return Self.tracking == nil && NSApp.isActive && !stopped && serving && presented && !pause.shielded &&
            (window as? OwnerWindow)?.covered != true &&
            browser.window === window && !browser.isHiddenOrHasHiddenAncestor && browser.alphaValue > 0 && !browser.visibleRect.isEmpty
    }

    fileprivate func press(_ event: NSEvent) {
        cancelMenu()
        guard event.type == .rightMouseDown || (event.type == .leftMouseDown && event.modifierFlags.contains(.control)),
              acceptsMenu(event) else { return }
        guard let monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown], handler: { [weak self] next in
            if next.type != .keyDown || next.keyCode == 53 { self?.cancelMenu() }
            return next
        }) else { return }
        let token = UUID().uuidString
        menuState = .pressed(event, token: token, monitor: monitor)
        browser.evaluateJavaScript("window.menuPress='\(token)'", in: nil, in: Self.menuWorld)
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in
            if case .pressed(_, let active, _) = self?.menuState, active == token { self?.cancelMenu() }
        }
    }

    @objc private func menuFocusChanged(_ note: Notification) {
        guard menuState != nil else { return }
        if let other = note.object as? NSWindow {
            if note.name == NSWindow.didResignKeyNotification {
                guard case .pressed = menuState, other === window else { return }
            } else if other === window || String(describing: type(of: other)) == "NSPopupMenuWindow" { return }
        }
        cancelMenu()
    }

    func cancelMenu() {
        let state = menuState
        menuState = nil
        switch state {
        case .pressed(_, _, let monitor): NSEvent.removeMonitor(monitor)
        case .tracking(let menu): menu.cancelTracking()
        case nil: break
        }
    }

    fileprivate func contextMenu(_ message: WKScriptMessage) -> String? {
        guard case .pressed(let event, let token, _) = menuState,
              let data = currentBody(message), data["press"] as? String == token else { return nil }
        cancelMenu()
        guard acceptsMenu(event), let items = data["items"] as? [[String: String]], (1...32).contains(items.count) else { return nil }
        let menu = PageMenu()
        menu.autoenablesItems = false
        var ids = Set<String>()
        for item in items {
            guard let id = item["id"], (1...128).contains(id.utf8.count), ids.insert(id).inserted,
                  let title = item["title"], title.utf8.count <= 256, !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  title.rangeOfCharacter(from: .controlCharacters.union(.newlines)) == nil else { return nil }
            let entry = menu.addItem(withTitle: title, action: #selector(PageMenu.choose(_:)), keyEquivalent: "")
            entry.target = menu
            entry.representedObject = id
        }
        menuState = .tracking(menu)
        Self.tracking = menu
        NSMenu.popUpContextMenu(menu, with: event, for: browser)
        Self.tracking = nil
        guard case .tracking = menuState else { return nil }
        menuState = nil
        return menu.choice
    }

    private static let menuScript = #"""
    (()=>{
      const bridge=window.webkit.messageHandlers.koMenu;
      let pending;
      addEventListener('contextmenu',event=>{
        if(event.isTrusted&&(event.button===2||event.button===0&&event.ctrlKey)){
          pending={click:new WeakRef(event),press:window.menuPress};
          window.menuPress=null;
        }
      },true);
      addEventListener('ko-menu',async request=>{
        const click=pending?.click.deref();
        if(!click?.isTrusted||!click.eventPhase||!click.defaultPrevented||typeof request.detail!=='string'||request.detail.length>65536)return;
        const {press}=pending;
        pending=null;
        const {serial,items}=JSON.parse(request.detail);
        request.preventDefault();
        let choice=null;
        try{choice=await bridge.postMessage({document:'__KO_DOCUMENT__',press,items})??null}catch{}
        dispatchEvent(new CustomEvent('ko-menu-'+serial,{detail:choice}));
      },true);
    })();
    """#

    private static let pageMenuScript = #"""
    (()=>{
      let click,serial=0;
      addEventListener('contextmenu',event=>{if(event.isTrusted)click=new WeakRef(event)},true);
      Object.defineProperty(window.ko??={},'contextMenu',{value(event,items){
        if(!event?.isTrusted||event!==click?.deref()||!event.eventPhase||!event.defaultPrevented)return Promise.resolve(null);
        click=null;
        const name='ko-menu-'+(++serial);
        return new Promise(resolve=>{
          const reply=event=>resolve(event.detail);
          const request=new CustomEvent('ko-menu',{cancelable:true,detail:JSON.stringify({serial,items})});
          addEventListener(name,reply,{once:true,capture:true});
          if(dispatchEvent(request)){removeEventListener(name,reply,true);resolve(null)}
        });
      }});
    })();
    """#

    // The limits are those of ko_wire/src/ids.rs, as `ShownRecord(json:)` has them.
    private static let selectionScript = #"""
    (()=>{
      const bridge=window.webkit.messageHandlers.koSelect,generation='__KO_DOCUMENT__',seed=__KO_SEED__,listeners=new Set();
      let serial=__KO_SERIAL__,selected=seed===null?undefined:{id:seed},given=false;
      // WebKit can call didFinish before the document's inline modules run.
      let latest=serial;
      let startup=new Promise(resolve=>window.addEventListener('DOMContentLoaded',()=>{
        startup=undefined;resolve();
      },{capture:true,once:true}));
      const checked=record=>{
        const refuse=field=>{throw new TypeError(`Invalid record ${field}`)};
        for(const field of ['app','started','selectable','closeable','promptable'])if(record[field]!==undefined)refuse(field);
        const {id,state,kind,progress,colour}=record;
        if(typeof id!=='string'||id!==''&&(id.length>128||!/^[\w.+-]{1,32}(\/[\w.+-]{1,32}){0,7}$/.test(id)))refuse('id');
        for(const [field,max] of [['title',192],['msg',2048],['label',16]]){
          const text=record[field];
          if(text!==undefined&&(typeof text!=='string'||!text||!text.isWellFormed()||/\p{Cc}/u.test(text)||new TextEncoder().encode(text).length>max))refuse(field);
        }
        const within=(number,max)=>number===undefined||Number.isInteger(number)&&number>=0&&number<=max;
        if(!within(colour,5))refuse('colour');
        if(!within(progress,100))refuse('progress');
        if(state!==undefined&&!['idle','working','done','blocked','error'].includes(state))refuse('state');
        if(kind!==undefined&&!['permission','question','auth'].includes(kind))refuse('kind');
        return record;
      };
      Object.defineProperties(window.ko??={},{
        selected:{configurable:true,get:()=>selected},
        select:{configurable:true,value(target){
          const next=target===undefined?undefined:checked(typeof target==='string'?{id:target}:{...target});
          const json=next===undefined?null:JSON.stringify(next);
          if(json===undefined)throw new TypeError('Invalid record');
          selected=next;
          given=true;
          bridge.postMessage({document:generation,after:serial,selected:json});
        }},
        onSelect:{configurable:true,value(listener){listeners.add(listener);return()=>{listeners.delete(listener)}}}
      });
      window.__koPick=async(document,pick,id)=>{
        if(document!==generation||pick<latest)return;
        latest=pick;
        if(startup&&!listeners.size){
          await startup;
          if(pick!==latest)return;
        }
        const repeated=pick<=serial;
        if(!repeated)serial=pick;
        if(!listeners.size){if(!given)selected=undefined}
        else if(!repeated){
          if(selected?.id!==id){selected={id};given=false}
          const shown=selected;
          await Promise.all([...listeners].map(listener=>new Promise(resolve=>resolve(listener(shown))).catch(error=>reportError(error))));
        }
        return selected;
      };
    })();
    """#

    private static let socketScript = #"""
    (()=>{
      const bridge=window.webkit.messageHandlers.koSocket, sockets=new Map();let serial=0;
      const documentID='__KO_DOCUMENT__',MAX_PENDING_BYTES=1048576,MAX_PENDING_SENDS=256;
      window.__koFocus=(pane,record)=>window.webkit.messageHandlers.koFocus.postMessage({document:documentID,pane:String(pane),...(record==null?{}:{record:String(record)})});
      window.__koComposer=(state)=>window.webkit.messageHandlers.koComposer.postMessage({document:documentID,state});
      window.__koPreview=(url)=>window.webkit.messageHandlers.koPreview.postMessage({document:documentID,url});
      const post=(s,action,args={})=>bridge.postMessage({document:documentID,id:s._id,action,...args});
      class Socket extends EventTarget {
        static CONNECTING=0;static OPEN=1;static CLOSING=2;static CLOSED=3;
        CONNECTING=0;OPEN=1;CLOSING=2;CLOSED=3;
        constructor(raw,protocols=[]){
          super();const url=new URL(raw,location.href);
          if(url.protocol!=='ko:'||url.host!==location.host||url.username||url.password||url.hash)throw new DOMException('Only this pane is allowed','SecurityError');
          if(protocols.length>0)throw new DOMException('Subprotocols are not supported','SyntaxError');
          this._id=++serial;this._url=url.href;this._state=0;this._pending=0;this._nativeBuffer=0;this._binaryType='blob';this._queue=[];this._pendingSends=0;this._draining=false;this._closing=null;
          sockets.set(this._id,this);post(this,'open',{url:url.href});
        }
        get url(){return this._url}get readyState(){return this._state}get protocol(){return ''}get extensions(){return ''}
        get bufferedAmount(){if(this._state===1)post(this,'buffer');return this._pending+this._nativeBuffer}
        get binaryType(){return this._binaryType}set binaryType(v){if(v==='blob'||v==='arraybuffer')this._binaryType=v}
        send(value){
          if(this._state===0)throw new DOMException('Connecting','InvalidStateError');if(this._state!==1)return;
          const binary=value instanceof Blob||value instanceof ArrayBuffer||ArrayBuffer.isView(value);let bytes;
          if(typeof value==='string')bytes=new TextEncoder().encode(value);
          else if(value instanceof Blob)bytes=value;
          else if(value instanceof ArrayBuffer)bytes=new Uint8Array(value);
          else if(ArrayBuffer.isView(value))bytes=new Uint8Array(value.buffer,value.byteOffset,value.byteLength);
          else bytes=new TextEncoder().encode(String(value));
          const size=bytes instanceof Blob?bytes.size:bytes.byteLength;
          if(size>65536){this._state=2;this._closing={code:1009,reason:'Message too large'};this._drain();return}
          if(this._pending+size>MAX_PENDING_BYTES||this._pendingSends>=MAX_PENDING_SENDS){this._abort();return}
          this._pending+=size;this._pendingSends++;this._queue.push({bytes:binary&&!(bytes instanceof Blob)?bytes.slice():bytes,binary});this._drain();
        }
        close(code=1000,reason=''){
          reason=String(reason);if(code!==1000&&(code<3000||code>4999))throw new DOMException('Invalid close code','InvalidAccessError');
          if(new TextEncoder().encode(reason).length>123)throw new DOMException('Reason too long','SyntaxError');
          if(this._state>=2)return;this._state=2;this._closing={code,reason};this._drain();
        }
        _finish(code,reason,clean){if(this._state===3)return;this._state=3;this._queue=[];this._pending=0;this._pendingSends=0;this._nativeBuffer=0;sockets.delete(this._id);if(!clean)this._emit(new Event('error'));this._emit(new CloseEvent('close',{code,reason,wasClean:clean}))}
        _abort(){if(this._state===3)return;post(this,'abort');this._finish(1006,'Send queue full',false)}
        async _drain(){
          if(this._draining)return;this._draining=true;
          try{
            while(this._queue.length&&this._state!==3){
              let {bytes,binary}=this._queue.shift();
              if(bytes instanceof Blob)bytes=new Uint8Array(await bytes.arrayBuffer());
              if(this._state===3)return;
              let text='';for(let offset=0;offset<bytes.length;offset+=8192)text+=String.fromCharCode(...bytes.subarray(offset,offset+8192));
              post(this,'send',{data:btoa(text),binary});
            }
            if(this._state===2&&this._closing){post(this,'close',this._closing);this._closing=null}
          }catch{this._abort()}finally{this._draining=false}
        }
        _emit(event){this.dispatchEvent(event);const handler=this['on'+event.type];if(typeof handler==='function')handler.call(this,event)}
      }
      for(const name of ['open','message','close','error'])Socket.prototype['on'+name]=null;
      window.__koSocketEvent=(generation,id,e)=>{if(generation!==documentID)return;const s=sockets.get(id);if(!s)return;
        if(e.type==='open'){if(s._state===0){s._state=1;s._emit(new Event('open'))}}
        else if(e.type==='message'){const bytes=Uint8Array.from(atob(e.data),c=>c.charCodeAt(0));const data=e.binary?(s.binaryType==='blob'?new Blob([bytes]):bytes.buffer):new TextDecoder().decode(bytes);s._emit(new MessageEvent('message',{data,origin:location.origin}))}
        else if(e.type==='buffer'){if(e.ack)s._pendingSends=Math.max(0,s._pendingSends-1);s._pending=Math.max(0,s._pending-e.sent);s._nativeBuffer=e.amount}
        else if(e.type==='error')s._emit(new Event('error'));
        else if(e.type==='close')s._finish(e.code,e.reason,e.clean);
      };window.WebSocket=Socket;
    })();
    """#
}
