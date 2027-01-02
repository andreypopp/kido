import AppKit
import GhosttyKit
import KoClientKit
import KoModel
import PaneGeometry
import SidebarFeed
import WebKit

final class SessionView: NSView {
    // The client whose views feed the panes.
    weak var client: KoClient? {
        didSet {
            if client !== oldValue {
                webviewStores.removeAll()
                reportedPages = [:]
                disposeParked { _ in true }
                for pane in retainedPanes { pane.releaseWebview() }
            }
        }
    }
    private var webviewStores: [PaneID: WKWebsiteDataStore] = [:]
    private var reportedPages: [PaneID: KoSchema.PageView] = [:]
    private var pageReportQueued = false
    private var unclosedAnswers: [PageAnswer] = []
    // The panes whose page lives while no WindowView has them, hidden and in no window.
    private var parked: [PaneID: (view: PaneView, chrome: PaneChrome, placed: Bool)] = [:]

    func resetPageReport() {
        reportedPages = [:]
        reportPages()
    }

    func reportPages() {
        guard !pageReportQueued else { return }
        pageReportQueued = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            pageReportQueued = false
            guard let client, client.rendersWebview else { return }
            let views = Dictionary(uniqueKeysWithValues: retainedPanes.compactMap { pane in pane.webviewView.map { (pane.pane, $0.pageView) } })
            for pane in Set(views.keys).union(reportedPages.keys) where views[pane] != reportedPages[pane] {
                do { try client.pageView(pane: pane, view: views[pane]); reportedPages[pane] = views[pane] }
                catch { debug("page view of \(pane) not reported: \(error)") }
            }
        }
    }

    func answer(_ ask: KoPageAsk, client: KoClient) {
        guard client === self.client, let view = webview(ask.pane) ?? loadPage(ask.pane, client: client) else {
            return note("page ask \(ask.ask) has no view of \(ask.pane)")
        }
        do {
            unclosedAnswers.append(try view.answer(ask, client: client) { [weak self] answer in
                self?.unclosedAnswers.removeAll { $0 === answer }
                self?.updateWebview()
            })
            note("page ask \(ask.ask) kind=\(ask.kind) pane=\(ask.pane) caller=\(ask.caller?.description ?? "ko")")
        } catch {
            note("page ask \(ask.ask) not answered: \(error)")
            updateWebview()
        }
    }

    func endAnswers() {
        guard !unclosedAnswers.isEmpty else { return }
        unclosedAnswers.forEach { $0.end(.released) }
        unclosedAnswers = []
        updateWebview()
    }

    private func loadPage(_ id: PaneID, client: KoClient) -> WebviewPaneView? {
        let pane: PaneView
        if let retained = retainedPanes.first(where: { $0.pane == id }) { pane = retained }
        else {
            guard let made = makePane(id) else { return nil }
            made.attach(client)
            park(made, PaneChrome(pane: id, runtime: runtime))
            pane = made
        }
        guard let value = surface(id) else { return nil }
        pane.updateSurface(value, dataStore: webviewStore(id), hidden: true)
        updateWebview()
        return pane.webviewView
    }

    private func park(_ view: PaneView, _ chrome: PaneChrome) {
        view.onSelect = {}
        view.cursorHost = nil
        view.onAlternateChange = {}
        view.onCapsuleChange = {}
        view.isHidden = true
        chrome.isHidden = true
        chrome.subviews.first { $0 is PaneToolbar }?.removeFromSuperview()
        view.webviewView?.present(false)
        parked[view.pane] = (view, chrome, !chrome.frame.isEmpty)
        placeParked(view.pane)
    }

    func unpark(_ id: PaneID) -> (view: PaneView, chrome: PaneChrome)? { parked.removeValue(forKey: id).map { ($0.view, $0.chrome) } }

    // AppKit lays out no view that is in no window.
    private func placeParked(_ id: PaneID) {
        guard let (view, chrome, placed) = parked[id] else { return }
        if !placed, let cell, let place = (try? client?.model())?.layout.layout.locate(id)?.place {
            let layout = switch place { case .tiled(let window): Layout(window); case .float(let float): Layout(floats: [float], active: nil) }
            if let cells = layout.root.panes.first(where: { $0.id == id })?.geometry {
                chrome.frame = CGRect(x: 0, y: 0, width: CGFloat(cells.width) * cell.width, height: CGFloat(cells.height) * cell.height)
                chrome.content = chrome.bounds
                view.frame = chrome.bounds
            }
        }
        for overlay in view.chromeViews where overlay.superview !== chrome { chrome.addSubview(overlay) }
        view.layoutPage()
    }

    private func parkAnswering(_ window: WindowView) {
        for pane in window.retainedPanes where pane.webviewView?.answers.isEmpty == false {
            if let slot = window.take(pane.pane) { park(slot.view, slot.chrome) }
        }
    }

    private func disposeParked(_ gone: (PaneView) -> Bool) {
        for (id, slot) in parked where gone(slot.view) {
            parked[id] = nil
            slot.view.dispose()
        }
    }

    func makePane(_ id: PaneID) -> PaneView? {
        guard let view = surface(id).flatMap({ PaneView(runtime: runtime, pane: id, font: font, host: host, surface: $0) }) else { return nil }
        view.onURL = { [weak self] in self?.onURL($0) }
        view.recordSelected = { [weak self] record in self?.recordSelected(id, record) }
        view.recordChanged = { [weak self] in self?.recordChanged() }
        view.pageMoved = { [weak self] in self?.pageMoved() }
        view.wantedRecord = { [weak self] in self?.wantedRecord(id) }
        view.recordPick = { [weak self] in self?.recordPick(id) }
        view.pageChanged = { [weak self] in self?.reportPages() }
        view.rowTitle = { [weak self] in self?.rowTitle($0) ?? $0.description }
        view.canPrompt = { [weak self] in self?.canPrompt() == true }
        view.onPrompt = { [weak self] pane, quote, preselect in self?.onPrompt(pane, quote, preselect) }
        view.onCommand = { [weak self] command in self?.paneCommand(command, id) }
        view.floatState = { [weak self] in self?.floatState(id) }
        view.canZoom = { [weak self] in self?.canZoom(id) == true }
        view.onCellChange = { [weak self] in self?.cellChanged() }
        view.onFontChange = { [weak self] in self?.fontChanged($0) }
        view.onFontAction = { [weak self] in self?.changeFont($0) ?? false }
        view.onFontKey = { [weak self] in self?.fontKey($0) ?? false }
        view.outageBannerVisible = { [weak self] in self?.outageBannerVisible() == true }
        view.pageTitle = { [weak self] in self?.paneTitle(id) ?? "" }
        view.people = people(id)
        view.pageMetric = { [weak self] in (self?.font ?? 0, self?.cell ?? .zero) }
        return view
    }

    var host = Host.local
    var surface: (PaneID) -> KoSchema.Surface? = { _ in nil }
    var paneTitle: (PaneID) -> String = { _ in "" }
    var people: (PaneID) -> [PersonMark] = { _ in [] }
    var recordSelected: (PaneID, String) -> Void = { _, _ in }
    var recordChanged: () -> Void = {}
    var pageMoved: () -> Void = {}
    var wantedRecord: (PaneID) -> String? = { _ in nil }
    var recordPick: (PaneID) -> WebviewPaneView.RecordPick? = { _ in nil }
    private var hiddenWebview: [PaneID] = []
    private var webviewQueued = false

    func updateSurface(_ pane: PaneView) {
        guard let value = surface(pane.pane) else { pane.releaseWebview(); return }
        pane.updateSurface(value, dataStore: webviewStore(pane.pane))
    }

    private func webviewStore(_ id: PaneID) -> WKWebsiteDataStore {
        if let store = webviewStores[id] { return store }
        let store = WKWebsiteDataStore.nonPersistent()
        webviewStores[id] = store
        return store
    }

    func updateWebview() {
        guard !webviewQueued else { return }
        webviewQueued = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            webviewQueued = false
            let live = retainedPanes
            let hidden = live.filter { $0.isHiddenOrHasHiddenAncestor && $0.webviewView != nil }
            let ids = Set(hidden.map(\.pane))
            hiddenWebview.removeAll { !ids.contains($0) }
            hiddenWebview.append(contentsOf: hidden.map(\.pane).filter { !hiddenWebview.contains($0) })
            let pages = Dictionary(uniqueKeysWithValues: hidden.compactMap { pane in pane.webviewView.map { (pane.pane, $0) } })
            let idle = hiddenWebview.filter { pages[$0]?.answers.isEmpty == true }
            let unseen = idle.filter { pages[$0]?.presented == false }, seen = idle.filter { pages[$0]?.presented == true }
            let release = Set((unseen + seen).prefix(max(0, idle.count - runtime.values.webview.keepHidden)))
            for pane in live {
                if release.contains(pane.pane) { pane.releaseWebview() } else { updateSurface(pane) }
            }
            hiddenWebview.removeAll { release.contains($0) }
            for view in views { view.releaseUnusedPanes() }
            disposeParked { $0.webviewView == nil }
        }
    }
    var outageBannerVisible: () -> Bool = { false }
    var ownsFloats: () -> Bool = { true }
    var floatDropView: (CGPoint, PaneID) -> WindowView? = { _, _ in nil }
    var dockFloat: (KoSchema.Edit, WindowView, WindowID?) -> Void = { _, _, _ in }
    var hostFocusChanged: (NSResponder?, NSResponder?) -> Void = { _, _ in }
    func contains(_ pane: PaneView) -> Bool { views.contains { $0.contains(pane) } }
    var hostWindows: [FloatWindow] { views.flatMap(\.hostWindows) }
    var inputWindow: NSWindow? { hostWindows.first { $0.isInputWindow } ?? window }
    var edit: (KoSchema.Edit, LayoutEditor.Key?) -> Void = { _, _ in }
    var editSelecting: (KoSchema.Edit) -> Void = { _ in }
    var floatState: (PaneID) -> PaneFloatState? = { _ in nil }
    var canZoom: (PaneID) -> Bool = { _ in false }
    var canDrag: (PaneID) -> Bool = { _ in false }
    var zoomed: (WindowID) -> Bool = { _ in false }
    var editing: () -> Bool = { false }
    var selectPane: (PaneID) -> Void = { _ in }
    var paneCommand: (PaneCommand, PaneID) -> Void = { _, _ in }
    var sizeClient: (KoSize, [KoWindowSize]) -> Bool = { _, _ in false }
    private struct Report: Equatable {
        let viewport: KoSize
        let windows: [KoWindowSize]
    }
    private var requestedSize: KoSize?
    private var sentSize: Report?

    func resetSizeReport() { sentSize = nil }

    // The size for the server, sent at most once a frame and only when it or the cell's pixels changed.
    func requestSize(cols: Int, rows: Int, immediately: Bool = false) {
        let queued = requestedSize != nil
        requestedSize = KoSize(cols: cols, rows: rows, cell: cellPixels)
        if immediately { return sendRequestedSize() }
        guard !queued else { return }
        DispatchQueue.main.async { [weak self] in self?.sendRequestedSize() }
    }

    private func sendRequestedSize() {
        guard let size = requestedSize else { return }
        requestedSize = nil
        let windows = shown?.sizeReport(viewport: size) ?? []
        let report = Report(viewport: size, windows: windows)
        guard sentSize != report else { return }
        if sizeClient(size, windows) { sentSize = report }
    }
    #if KIDO_VISUAL
    var visualReconciled: (WindowView) -> Void = { _ in }
    #endif
    var reorder = Reorder()
    var onPaneChange: () -> Void = {}
    var sidebarFocused: () -> Bool = { false }
    var paneDrop: (NSPoint, PaneID, WindowID?, PaneDragOffer.NewWindow?, PaneDropMotion) -> PaneDropPlace = { _, _, _, _, _ in .refuses }
    var paneDragMarks: (PaneDragMarks?) -> Void = { _ in }
    var paneDragOffer: (PaneID, WindowView.Content) -> PaneDragOffer = { pane, _ in .init(pane: pane, allowed: []) }
    var floatMoveEnded: (FloatWindow) -> Void = { _ in }
    var rowTitle: (PaneID) -> String = { $0.description }
    var springLoadDelay: TimeInterval = 0.6
    var springLoadWindow: (WindowID, _ keepingFocus: Bool) -> Void = { _, _ in }
    private(set) var updating = false
    private var showAfterUpdate: (window: WindowID, keepingFocus: Bool)?

    func restoreWindowAfterDrag(_ window: WindowID, keepingFocus: Bool) {
        if updating { showAfterUpdate = (window, keepingFocus) }
        else {
            springLoadWindow(window, keepingFocus)
            if !keepingFocus { windows[window]?.focusActive(force: true) }
        }
    }

    private func finishUpdate(_ previous: Bool) {
        updating = previous
        if !updating, let pending = showAfterUpdate {
            showAfterUpdate = nil
            springLoadWindow(pending.window, pending.keepingFocus)
        }
    }
    let runtime: GhosttyRuntime
    private let metric: SessionMetric?
    var canPrompt: () -> Bool = { false }
    var onURL: (String) -> Void = { _ in }
    var onPrompt: (PaneView, String?, KoSchema.PromptTarget?) -> Void = { _, _, _ in }
    // Where the panes run, from the model.
    private(set) var marks: [PaneID: RuntimeMark] = [:]
    private(set) var windows: [WindowID: WindowView] = [:]
    private(set) var floatLayers: [SessionID: WindowView] = [:]
    var views: [WindowView] { Array(windows.values) + Array(floatLayers.values) }
    private(set) var recent: [WindowID] = []
    private static let budget = 32

    init(runtime: GhosttyRuntime) {
        self.runtime = runtime
        metric = SessionMetric(runtime: runtime, scale: NSScreen.main?.backingScaleFactor ?? 2)
        super.init(frame: .zero)
        wantsLayer = true
        clipsToBounds = true
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    func close() {
        disposeParked { _ in true }
        for view in views { view.close() }
        webviewStores.removeAll()
        windows = [:]
        floatLayers = [:]
        recent = []
        removeFromSuperview()
    }

    func updateBackground() {
        for view in views { view.updateBackground() }
    }

    func reloadConfig(font: Float?) {
        syncMetricScale()
        metric?.reloadConfig(runtime.config, font: font)
        forEachPane { $0.reloadConfig(font: font) }
        cellChanged()
        updateWebview()
    }

    func updateColorScheme() {
        forEachPane { if let surface = $0.surface { ghostty_surface_set_color_scheme(surface, runtime.colorScheme) } }
    }

    func update(_ sessions: [KoSchema.OpenSession], shown window: WindowID?, selected: PaneID?, marks: [PaneID: RuntimeMark]) {
        let previousUpdate = updating
        updating = true
        defer { finishUpdate(previousUpdate) }
        let marked = self.marks
        self.marks = marks
        let changed = Set(marked.keys).union(marks.keys).filter { marked[$0] != marks[$0] }
        let focused = PaneView.owner(inputWindow?.firstResponder)
        let paneFocused = focused.map(contains) == true
        let focusedWindow = focused?.window
        let wasKey = focusedWindow?.isKeyWindow == true
        let previous = floatLayers.values.compactMap(\.active).first ?? shown?.active
        let previousView = views.first { $0.displayedPanes.contains { $0.pane == previous } }
        let old = windows
        let oldLayers = floatLayers
        for session in sessions {
            for w in session.windows where w.id == window || recent.contains(w.id) {
                if windows[w.id] == nil { installWindow(w) }
            }
            if !session.floats.isEmpty || floatLayers[session.id]?.hasFloatState == true {
                _ = floatLayer(for: session.id)
            }
        }
        var sources: [PaneID: WindowView] = [:]
        for view in views { for pane in view.retainedPanes { sources[pane.pane] = view } }
        for session in sessions {
            let layer = floatLayers[session.id]
            layer?.updateMemory(tiled: Set(session.windows.flatMap(\.panes)), floats: Set(session.floats.map(\.pane)))
            for float in session.floats {
                guard let layer else { continue }
                if let source = sources[float.pane], source !== layer, let record = source.take(float.pane) {
                    layer.adopt(float.pane, view: record.view, chrome: record.chrome)
                    sources[float.pane] = layer
                }
            }
            for w in session.windows {
                guard let destination = windows[w.id] else { continue }
                for pane in w.panes {
                    if let source = sources[pane], source !== destination, let record = source.take(pane) {
                        destination.adopt(pane, view: record.view, chrome: record.chrome)
                        sources[pane] = destination
                    }
                }
            }
        }
        windows = windows.filter { id, _ in sessions.contains { $0.windows.contains { $0.id == id } } && (id == window || recent.contains(id)) }
        for session in sessions {
            for w in session.windows {
                let active = selected.flatMap { w.panes.contains($0) ? $0 : nil }
                windows[w.id]?.name = w.name
                windows[w.id]?.update(Layout(w, active: active), Layout(w, visible: true, active: active))
            }
            if let layer = floatLayers[session.id] {
                let layout = Layout(floats: session.floats, active: selected)
                layer.update(layout, layout)
                if ownsFloats() && !layer.hot { _ = layer.present() }
            }
        }
        floatLayers = floatLayers.filter { id, layer in sessions.contains { $0.id == id } && layer.hasFloatState }
        let gone = old.filter { windows[$0.key] == nil }.map(\.value) + oldLayers.filter { floatLayers[$0.key] == nil }.map(\.value)
        for view in gone {
            parkAnswering(view)
            view.close()
        }
        if !webviewStores.isEmpty || !parked.isEmpty {
            let live = Set(sessions.flatMap { $0.windows.flatMap(\.panes) + $0.floats.map(\.pane) })
            webviewStores = webviewStores.filter { live.contains($0.key) }
            disposeParked { !live.contains($0.pane) }
        }
        recent.removeAll { windows[$0] == nil }
        if !changed.isEmpty { views.forEach { $0.marksChanged(changed, banded: Set(marked.keys) != Set(marks.keys)) } }
        if let focused, pane(focused.pane) === focused, focused.window !== focusedWindow, wasKey {
            focused.window?.makeKeyAndOrderFront(nil)
            focused.window?.makeFirstResponder(focused.inputResponder)
        }
        if paneFocused, !floatLayers.values.contains(where: { $0.movingFloat != nil }), let selected, selected != previous, let previousView,
           let next = views.first(where: { $0.displayedPanes.contains { $0.pane == selected } }), next !== previousView {
            // A closed float has given the key state to the window in front.
            focusPane(selected, makeKey: wasKey && focused.map { pane($0.pane) === $0 } == true)
        }
        if sentSize == nil { self.shown?.sizeClient() }
    }

    private func installWindow(_ window: KoSchema.Window) {
        let view = WindowView(runtime: runtime, content: .window(window.id))
        view.name = window.name
        view.frame = bounds
        view.isHidden = true
        addSubview(view)
        windows[window.id] = view
    }

    private func floatLayer(for session: SessionID) -> WindowView {
        if let layer = floatLayers[session] { return layer }
        let layer = WindowView(runtime: runtime, content: .floats(session))
        layer.frame = bounds
        layer.isHidden = true
        addSubview(layer)
        floatLayers[session] = layer
        return layer
    }

    func floatLayer(of pane: PaneID) -> WindowView? {
        guard let id = try? client?.model().layout.layout.locate(pane)?.session.id else { return nil }
        return floatLayer(for: id)
    }

    func adoptFloats(from source: SessionView) {
        for (id, layer) in source.floatLayers {
            floatLayer(for: id).adoptFloatHosts(layer.takeFloatHosts())
        }
    }

    func refreshFloats() { views.forEach { $0.refreshFloats() } }

    func syncHosts() { views.forEach { $0.syncHosts() } }

    func outageBannerChanged() {
        forEachPane { $0.refreshReconnect() }
        syncHosts()
    }

    func editsSettled() {
        views.forEach { $0.editsSettled() }
    }

    var springLoading: Bool { views.contains { $0.springLoading } }
    var shown: WindowView? { windows.values.first { !$0.isHidden } }
    var activePane: PaneView? { shown?.activePane }

    func show(_ window: WindowID?, keepingFocus: Bool = false) {
        let previousUpdate = updating
        updating = true
        defer { finishUpdate(previousUpdate) }
        let start = DispatchTime.now(), before = shown, last = recent.first
        let focused = OwnerWindow.focusedPane.map { $0.window === self.window && contains($0) } == true
        defer { updateWebview(); DispatchQueue.main.async { [weak self] in self?.evict() } }
        for (id, view) in windows { view.isHidden = id != window }
        guard let window, let view = windows[window], view !== before else { return }
        recent.removeAll { $0 == window }
        recent.insert(window, at: 0)
        let created = view.present()
        if !keepingFocus { view.focusActive(force: focused) }
        views.forEach { $0.refreshFloatIdentity() }
        debug("switch \(last?.description ?? "-")->\(window): created \(created), shown in \(milliseconds(since: start))")
    }

    private func evict() {
        var hot = 0
        for id in recent where hotSurfaces > Self.budget {
            guard let view = windows[id], view.hot else { continue }
            let count = view.retainedCount
            hot += count
            guard hot > Self.budget, view !== shown else { continue }
            debug("evict \(id): \(count) of \(hot) hot surfaces")
            hot -= count
            parkAnswering(view)
            view.evict()
        }
    }

    private var hotSurfaces: Int { windows.values.filter(\.hot).reduce(0) { $0 + $1.retainedCount } }
    #if KIDO_VISUAL
    var visualHotSurfaces: Int { hotSurfaces }
    #endif

    func invalidateClipboard() {
        forEachPane { $0.invalidateClipboard() }
    }

    func focusActive() {
        shown?.focusActive(force: true)
    }

    func focusPane(_ pane: PaneID, makeKey: Bool = true) {
        guard let view = views.first(where: { $0.active == pane })?.activePane,
              !view.isHiddenOrHasHiddenAncestor, let target = view.window else { return }
        if makeKey { target.makeKeyAndOrderFront(nil) }
        target.makeFirstResponder(view.inputResponder)
    }

    func pane(_ pane: PaneID) -> PaneView? {
        shown?.displayedPanes.first { $0.pane == pane } ?? views.lazy.flatMap(\.displayedPanes).first { $0.pane == pane }
    }

    func windowName(_ window: WindowID) -> String? { windows[window]?.name }

    func retryImages() { retainedPanes.forEach { $0.retryImages() } }

    var retainedPanes: [PaneView] {
        (views.flatMap(\.retainedPanes) + parked.values.map(\.view)).sorted { $0.pane.number < $1.pane.number }
    }

    func webview(_ id: PaneID) -> WebviewPaneView? { retainedPanes.first { $0.pane == id }?.webviewView }

    private func forEachPane(_ body: (PaneView) -> Void) { retainedPanes.forEach(body) }

    private func syncMetricScale() {
        let pane = views.lazy.flatMap(\.retainedPanes).min { $0.pane.number < $1.pane.number }
        metric?.setScale(pane?.contentScale ?? window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2)
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        (window as? OwnerWindow)?.covered != true && super.performKeyEquivalent(with: event)
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        cellChanged()
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        cellChanged()
    }

    var cell: CGSize? {
        syncMetricScale()
        return metric?.cell
    }

    var cellPixels: KoSchema.CellPixels? {
        syncMetricScale()
        return metric?.cellPixels
    }

    var font: Float {
        syncMetricScale()
        return metric?.font ?? 0
    }

    func fontKey(_ event: NSEvent) -> Bool {
        guard let action = metric?.fontAction(event, config: runtime.config) else { return false }
        return changeFont(action)
    }

    func changeFont(_ action: SessionMetric.FontAction) -> Bool {
        syncMetricScale()
        guard let metric, metric.changeFont(action) else { return false }
        fontChanged(metric.font)
        return true
    }

    func fontChanged(_ points: Float) {
        if metric?.font != points { metric?.setFontSize(points) }
        forEachPane { pane in
            guard case .terminal = pane.paneContent, pane.font != points else { return }
            pane.reflow { pane.setFontSize(points) }
        }
        cellChanged()
        updateWebview()
    }

    // Every surface reports its own font and cell changes; one pass lays
    // them all out.
    private var relayoutQueued = false
    private var reportedCellPixels: KoSchema.CellPixels?

    func cellChanged() {
        guard !relayoutQueued else { return }
        relayoutQueued = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            relayoutQueued = false
            let next = cellPixels
            if let previous = reportedCellPixels, let next, previous != next, ownsFloats(),
               let sessions = try? client?.model().layout.layout.openSessions {
                for session in sessions {
                    for float in session.floats { edit(.float(KoSchema.EditFloat(cellPx: next, pane: float.pane)), .cell(float.pane)) }
                }
            }
            reportedCellPixels = next
            retainedPanes.forEach { $0.webviewView?.updateTheme() }
            views.forEach { $0.cellChanged() }
            parked.keys.forEach(placeParked)
        }
    }
}
