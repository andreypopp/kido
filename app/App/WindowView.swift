import AppKit
import GhosttyKit
import KoClientKit
import KoModel
import PaneGeometry
import SidebarFeed

private extension NSCursor.FrameResizePosition {
    var layoutEdge: PaneLayout.ResizeEdge {
        switch self {
        case .left: .left
        case .right: .right
        case .top: .top
        case .bottom: .bottom
        case .topLeft: .topLeft
        case .topRight: .topRight
        case .bottomLeft: .bottomLeft
        case .bottomRight: .bottomRight
        @unknown default: fatalError("Unknown resize edge")
        }
    }
}

final class WindowView: NSView {
    #if KIDO_VISUAL
    @MainActor static var toolbarFadeDuration: TimeInterval = 0.15
    #else
    static let toolbarFadeDuration: TimeInterval = 0.15
    #endif
    private let runtime: GhosttyRuntime
    enum Content { case window(WindowID), floats(SessionID) }
    private let content: Content
    var windowID: WindowID? { if case .window(let id) = content { id } else { nil } }
    var name = ""
    private var shown: (layout: Layout, visible: Layout)?
    enum FloatMemory {
        case docked(frame: CGRect, cols: Int, rows: Int)
        case popping(frame: CGRect, sent: CellPoint)
        case refloating(frame: CGRect, cols: Int, rows: Int, sent: CellPoint)
    }
    private var remembered: [PaneID: FloatMemory] = [:]
    private func remember(_ pane: PaneID, _ memory: FloatMemory) { remembered[pane] = memory }
    func updateMemory(tiled: Set<PaneID>, floats: Set<PaneID>) {
        for (pane, record) in retainedPaneViews where tiled.contains(pane) {
            guard let host = record.host, let geometry = layoutPane(pane)?.geometry else { continue }
            remembered[pane] = .docked(frame: host.frame.insetBy(dx: FloatWindow.margin, dy: FloatWindow.margin), cols: geometry.width, rows: geometry.height)
        }
        remembered = remembered.filter { tiled.contains($0.key) || floats.contains($0.key) }
    }
    private struct RetainedPane {
        let view: PaneView
        let chrome: PaneChrome
        var host: FloatWindow?
    }
    private var displayedPaneIDs: Set<PaneID> = []
    private var retainedPaneViews: [PaneID: RetainedPane] = [:]
    private var displayedEntries: [RetainedPane] { displayedPaneIDs.compactMap { retainedPaneViews[$0] } }
    private func displayed(_ id: PaneID) -> RetainedPane? { displayedPaneIDs.contains(id) ? retainedPaneViews[id] : nil }
    var retainedCount: Int { retainedPaneViews.count }
    var retainedPanes: [PaneView] { retainedPaneViews.values.map(\.view) }
    func contains(_ pane: PaneView) -> Bool { retainedPaneViews[pane.pane]?.view === pane }
    var hostWindows: [FloatWindow] { retainedPaneViews.values.compactMap(\.host) }
    private var floatWindows: [PaneID: FloatWindow] { Dictionary(uniqueKeysWithValues: displayedPaneIDs.compactMap { id in retainedPaneViews[id]?.host.map { (id, $0) } }) }
    var hasFloats: Bool { shown?.layout.root.panes.contains { $0.layer != .tiled } == true }
    var hasFloatState: Bool {
        hasFloats || !remembered.isEmpty
    }
    var cancelsDrag: Bool { paneDrag != nil }
    var inputWindow: NSWindow? { session?.inputWindow ?? window }

    func releaseUnusedPanes() {
        for (id, slot) in retainedPaneViews where !displayedPaneIDs.contains(id) && slot.view.webviewView == nil {
            guard slot.host == nil else { continue }
            slot.view.chromeViews.forEach { $0.removeFromSuperview() }
            slot.chrome.removeFromSuperview()
            if case .terminal(let terminal) = slot.view.paneContent { terminal.scroller.removeFromSuperview() }
            slot.view.dispose()
            slot.view.removeFromSuperview()
            retainedPaneViews.removeValue(forKey: id)
        }
    }
    var paneIDs: [PaneID] {
        guard let shown else { return [] }
        return shown.layout.root.panes.map(\.id) + shown.visible.root.panes.map(\.id)
    }
    private(set) var active: PaneID? {
        didSet {
            if active != oldValue, let session, !session.updating { session.onPaneChange() }
        }
    }
    private var needsReconcile = true
    private var dividers: [NSBox] = []
    private var backings: [PaneID: NSBox] = [:]
    private var toolbar: PaneToolbar?
    private let preview = PaneDropPreview()
    private let ghostView = PaneDropPreview()
    override var isHidden: Bool {
        didSet {
            guard isHidden != oldValue else { return }
            needsReconcile = true
            if isHidden {
                if case .pane(_, _, _, let route) = paneDrag, case .own = route { endDrag() }
                else if case .pane = paneDrag {} else { endDrag() }
                toolbar?.removeFromSuperview(); toolbar = nil; raisedFor = nil
            } else { raiseActiveFloat() }
            syncHosts()
        }
    }

    init(runtime: GhosttyRuntime, content: Content) {
        self.runtime = runtime
        self.content = content
        super.init(frame: .zero)
        autoresizingMask = [.width, .height]
        wantsLayer = true
        layer?.backgroundColor = runtime.background.cgColor
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    override var isFlipped: Bool { true }

    var displayedPanes: [PaneView] { displayedEntries.map(\.view) }

    #if KIDO_VISUAL
    var visualGeometryReady: Bool {
        guard let shown, let placement else { return false }
        let seen = Dictionary(uniqueKeysWithValues: shown.visible.root.panes.map { ($0.id, $0) })
        let fitted = displayedPanes.allSatisfy { view in
            guard !view.isHidden, let pane = seen[view.pane] else { return true }
            switch view.paneContent {
            case .page: return view.bounds.width > 0 && view.bounds.height > 0
            case .terminal(let terminal): return (Int(terminal.geometry.columns), Int(terminal.geometry.rows)) == (pane.geometry.width, pane.geometry.height)
            }
        }
        guard fitted else { return false }
        switch content {
        case .floats: return true
        case .window:
            let geometry = shown.visible.root.geometry
            return geometry.width == Int(placement.client.width) && geometry.height == Int(placement.client.height)
        }
    }
    var visualLayout: String {
        func rect(_ r: CGRect) -> String {
            [r.minX, r.minY, r.width, r.height].map { String(format: "%.2f", Double($0)) }.joined(separator: ",")
        }
        func bannerVisible(_ view: NSView) -> Bool {
            !view.isHidden && (view is Banner || view.subviews.contains(where: bannerVisible))
        }
        var lines = ["bounds=\(rect(bounds)) separator=\(placement.map { rect($0.topLine) } ?? "-") banner=\(window?.contentView.map(bannerVisible) ?? false)"]
        for pane in displayedPanes.filter({ !$0.isHidden }).sorted(by: { $0.pane.number < $1.pane.number }) {
            let chrome = retainedPaneViews[pane.pane]?.chrome
            let geometry = shown?.visible.root.panes.first { $0.id == chrome?.pane }
            let grid: CGRect = switch pane.paneContent {
            case .terminal(let terminal): CGRect(x: pane.frame.minX, y: pane.frame.minY + terminal.renderInsets.top,
                                                width: pane.frame.width, height: pane.frame.height - terminal.renderInsets.top - terminal.renderInsets.bottom)
            case .page: pane.frame
            }
            let shift = floatWindows[pane.pane].map { CGPoint(x: $0.rect.minX - (chrome?.frame.minX ?? 0), y: $0.rect.minY - (chrome?.frame.minY ?? 0)) } ?? .zero
            func main(_ r: CGRect) -> CGRect { r.offsetBy(dx: shift.x, dy: shift.y) }
            lines.append("\(pane.pane) cells=\(geometry.map { String(describing: $0.geometry) } ?? "-") layer=\(geometry.map { String(describing: $0.layer) } ?? "-") grid=\(rect(main(grid))) content=\(rect(main(pane.frame))) chrome=\(chrome.map { rect(main($0.frame)) } ?? "-") \(pane.visualState)")
        }
        lines += dividers.map { "divider=\(rect($0.frame))" }.sorted()
        lines += floatWindows.filter { pair in !pair.value.content.isHidden && shown?.visible.root.panes.contains { $0.id == pair.key && $0.layer != .tiled } == true }
            .sorted { $0.key.number < $1.key.number }.map { "float \($0.key)=\(rect($0.value.rect))" }
        return lines.joined(separator: "\n")
    }
    var visualPaneDragging: Bool { paneDrag != nil }
    var visualPreview: PaneDropPreview { preview }
    func visualFloatRect(_ id: PaneID) -> CGRect? { floatWindows[id]?.rect }
    var visualGhostView: PaneDropPreview { ghostView }
    var visualChipWindow: NSWindow? { chipWindow }
    var visualChipBody: CGRect? {
        guard let chipWindow, let view = chipWindow.contentView as? DragChip else { return nil }
        return chipWindow.convertToScreen(view.convert(view.body, to: nil))
    }
    var visualSidebarDragMonitoring: Bool { routeMonitor != nil }
    var visualSpringScheduled: Bool { spring != nil }
    var visualSidebarScrolling: Bool { sidebarScroll != nil }
    var visualFloatHosts: [FloatWindow] {
        (shown?.visible.root.panes ?? []).compactMap { pane -> (Int, FloatWindow)? in
            guard case .floating(let z) = pane.layer, let host = floatWindows[pane.id], !host.content.isHidden else { return nil }
            return (z, host)
        }.sorted { $0.0 < $1.0 }.map(\.1)
    }
    var visualChromes: [PaneChrome] { retainedPaneViews.values.map(\.chrome) }
    var visualGhost: CGRect? { ghostRect }
    var visualGhostWindow: NSWindow? { ghostWindow }
    func visualBeginDrag(_ pane: PaneID, _ event: NSEvent) { beginDrag(pane, event) }
    #endif

    var hot: Bool { !retainedPaneViews.isEmpty }

    var defersRestore: Bool {
        paneDrag != nil || drag != nil || floatWindows.values.contains { if case .awaitingMove = $0.position { true } else if case .awaitingDock = $0.position { true } else { false } } || session?.editing() == true || window?.inLiveResize == true
    }

    func updateBackground() {
        layer?.backgroundColor = runtime.background.cgColor
        hostWindows.forEach { $0.content.handles.foreground = runtime.foreground }
        updateFocusTreatment(forcePaper: true)
        for chrome in displayedEntries.map(\.chrome) {
            chrome.needsDisplay = true
            for overlay in chrome.subviews { overlay.needsDisplay = true }
        }
        dividers.forEach { $0.fillColor = runtime.separator }
    }

    private var session: SessionView? { superview as? SessionView }

    func update(_ layout: Layout, _ visible: Layout) {
        let changed = shown.map { $0.layout != layout || $0.visible != visible } ?? true
        func sameTopology(_ a: PaneGeometry.Node, _ b: PaneGeometry.Node) -> Bool {
            switch (a, b) {
            case (.pane(let a), .pane(let b)): a.id == b.id && a.layer == b.layer
            case (.split(let a, _, let ac), .split(let b, _, let bc)):
                a == b && ac.count == bc.count && zip(ac, bc).allSatisfy { sameTopology($0, $1) }
            default: false
            }
        }
        needsReconcile = needsReconcile || (shown.map { !sameTopology($0.layout.root, layout.root) || !sameTopology($0.visible.root, visible.root) } ?? true)
        let focusedPane = PaneView.owner(inputWindow?.firstResponder)
        let focusedWindow = focusedPane?.window
        let wasKey = focusedWindow?.isKeyWindow == true
        let paneFocused = focusedPane.map { focused in displayedPanes.contains { $0 === focused } } == true

        for id in retainedPaneViews.keys where !layout.root.panes.contains(where: { $0.id == id }) {
            retainedPaneViews[id]?.host?.detach()
            retainedPaneViews[id]?.host = nil
        }
        shown = (layout, visible)
        if let paneDrag {
            let valid: Bool = switch paneDrag {
            case .pane(let id, _, let source, let route):
                (route.destination.map { session?.windows[$0] != nil && session?.zoomed($0) == false } ?? true) && {
                    switch source {
                    case .tiled: !zoomed && visible.root.panes.contains { $0.id == id && $0.layer == .tiled }
                    case .float: layout.root.panes.contains { $0.id == id && $0.layer != .tiled }
                    }
                }()
            case .floating(let pane, _, _, _, _): layout.root.panes.contains { $0.id == pane.id && $0.layer != .tiled }
            }
            if !valid {
                #if KIDO_STRESS
                stressEvent("drag-layout-cancelled", zoomed ? "zoomed" : "source removed or changed layer")
                #endif
                cancelDrag()
            } else if dragStarted, let lastInput {
                switch paneDrag {
                case .pane, .floating(_, _, _, .move, _), .floating(_, _, _, .newWindow, _): updateDrag(lastInput)
                case .floating(_, _, _, .resize, _): break
                }
            }
        }
        releaseMovedFloats()
        let previous = active
        active = visible.root.panes.first { $0.active }?.id
        guard hot else { return }
        let known = displayedPanes.contains { $0.pane == active }
        if changed { relayout() }
        raiseActiveFloat()
        let reparented = focusedPane === activePane && focusedWindow !== activePane?.window
        if paneFocused && (active != previous || reparented) {
            if reparented && wasKey { activePane?.window?.makeKeyAndOrderFront(nil) }
            focusActive(force: true)
        } else if !known { focusActive(force: false) }
        refreshFloatIdentity()
    }

    private var raisedFor: PaneID?

    private func raiseActiveFloat() {
        guard active != raisedFor else { return }
        raisedFor = active
        let floats = shown?.layout.root.panes.filter { $0.layer != .tiled } ?? []
        guard let active, let float = floats.first(where: { $0.id == active }) else { return }
        if case .awaitingDock? = floatWindows[active]?.position { return }
        floatWindows[active]?.raise()
        guard case .floating(let z) = float.layer, z < floats.count - 1 else { return }
        session?.edit(.float(KoSchema.EditFloat(pane: active, z: floats.count)), nil)
    }

    func present() -> Int {
        let created = !hot
        relayout()
        sizeClient(immediately: true)
        return created ? retainedPanes.count : 0
    }

    func evict() {
        endDrag()
        ghostRect = nil
        for record in retainedPaneViews.values {
            record.host?.detach()
            record.view.dispose()
        }
        retainedPaneViews = [:]
        toolbar?.removeFromSuperview()
        toolbar = nil
        dividers = []
        backings = [:]
        needsReconcile = true
        subviews = []
        displayedPaneIDs = []
    }

    func focus(_ pane: PaneID) {
        active = pane
        updateFocusTreatment()
        focusActive(force: false)
    }

    var activePane: PaneView? { displayedPanes.first { $0.pane == active } }

    func focusActive(force: Bool) {
        guard let view = activePane, !view.isHiddenOrHasHiddenAncestor, let window, let input = inputWindow else { return }
        let focused = input.firstResponder
        guard force || focused === input || focused == nil || PaneView.owner(focused).map({ session?.contains($0) ?? contains($0) }) == true
        else { return }
        let target = view.window ?? window
        if target !== input, input.isKeyWindow { target.makeKeyAndOrderFront(nil) }
        target.makeFirstResponder(view.inputResponder)
    }

    func close() {
        evict()
        removeFromSuperview()
    }

    private func relayout() {
        if isHidden, case .window = content { return }
        guard let shown, window != nil else { return }
        if !needsReconcile { place(); return }
        let layoutPanes = shown.layout.root.panes.filter { pane in
            pane.layer == .tiled ? !isHidden : session?.ownsFloats() != false
        }
        for pane in layoutPanes { adoptParked(pane.id) }
        let existing = retainedPaneViews.mapValues(\.view)
        var views: [PaneID: PaneView] = [:]
        for pane in layoutPanes { views[pane.id] = existing[pane.id] ?? makePane(pane.id) }
        let actual = Set(views.values.lazy.map(\.pane))
        let removed = existing.values.filter { !actual.contains($0.pane) }
        for gone in removed {
            if let toolbar, toolbar.superview === retainedPaneViews[gone.pane]?.chrome { toolbar.removeFromSuperview(); self.toolbar = nil }
            gone.isHidden = true
            if case .terminal(let terminal) = gone.paneContent { terminal.scroller.removeFromSuperview() }
            retainedPaneViews[gone.pane]?.chrome.isHidden = true
            retainedPaneViews[gone.pane]?.host?.detach()
            if !shown.layout.root.panes.contains(where: { $0.id == gone.pane }) { retainedPaneViews[gone.pane]?.host = nil }
        }
        guard let placement else { return }
        let seen = Dictionary(uniqueKeysWithValues: shown.visible.root.panes.map { ($0.id, $0) })
        if let client = session?.client {
            for view in views.values where existing[view.pane] == nil { view.attach(client) }
        }
        var tiled: [NSView] = [], floating: [PaneID: [NSView]] = [:]
        backings = [:]
        var nextDisplayedPaneIDs: Set<PaneID> = []
        for pane in layoutPanes {
            guard let view = views[pane.id] else { continue }
            let presented = pane.layer == .tiled ? (seen[pane.id] ?? pane) : pane
            let g = presented.geometry
            view.isHidden = pane.layer == .tiled && (isHidden || seen[pane.id] == nil)
            let chrome = retainedPaneViews[view.pane].flatMap { $0.chrome.pane == pane.id ? $0.chrome : nil }
                ?? PaneChrome(pane: pane.id, runtime: runtime)
            let isFloating = pane.layer != .tiled
            let host = isFloating ? retainedPaneViews[view.pane]?.host ?? makeHost(pane.id, from: remembered[pane.id]) : nil
            retainedPaneViews[view.pane] = RetainedPane(view: view, chrome: chrome, host: host)
            nextDisplayedPaneIDs.insert(pane.id)
            chrome.select = view.onSelect
            chrome.hover = { [weak self] chrome, point in self?.hover(chrome, point) }
            chrome.wantsLayer = true
            chrome.layer?.cornerRadius = isFloating ? FloatWindow.radius : 0
            chrome.layer?.masksToBounds = isFloating
            place(chrome, view, g, placement, host: isFloating ? host : nil)
            chrome.isHidden = view.isHidden
            view.transparentPaper = !isFloating
            switch presented.layer {
            case .tiled:
                let backing = box(chrome.frame, fill: view.paperColor)
                backing.isHidden = view.isHidden
                backings[pane.id] = backing
                tiled += [backing, view, chrome]
            case .floating:
                if view.isHidden { floating[pane.id] = [view, chrome] }
                else {
                    let backing = box(chrome.frame, fill: runtime.background)
                    backing.wantsLayer = true
                    backing.cornerRadius = FloatWindow.radius
                    let shadow = NSShadow()
                    shadow.shadowColor = Chrome.floatShadow.color
                    shadow.shadowBlurRadius = Chrome.floatShadow.blur
                    shadow.shadowOffset = NSSize(width: 0, height: Chrome.floatShadow.offset)
                    backing.shadow = shadow
                    backings[pane.id] = backing
                    floating[pane.id] = [backing, view, chrome]
                }
            }
        }
        dividers = (shown.visible.root.dividers.map { drawnLine($0, placement, root: shown.visible.root) } + [placement.topLine]).map {
            box($0, fill: runtime.separator)
        }
        preview.frame = bounds
        preview.autoresizingMask = [.width, .height]
        let hidden = retainedPaneViews.values.filter { !actual.contains($0.view.pane) }.flatMap { [$0.view, $0.chrome] as [NSView] }
        subviews = hidden + dividers + tiled + [preview]
        displayedPaneIDs = nextDisplayedPaneIDs
        for (id, host) in floatWindows { host.content.show(floating[id] ?? []) }
        constrainFloats()
        syncHosts()
        for view in views.values where !view.isHiddenOrHasHiddenAncestor {
            session?.updateSurface(view)
        }
        updateFocusTreatment()
        session?.updateWebview()
        invalidateCursorRects()
        needsReconcile = false
        if let chrome = toolbar?.superview as? PaneChrome {
            hover(chrome, chrome.isHidden ? nil : chrome.window.map { chrome.convert($0.mouseLocationOutsideOfEventStream, from: nil) })
        }
        sizeClient()
        #if KIDO_VISUAL
        session?.visualReconciled(self)
        #endif
    }

    func place() {
        guard !isHidden || hasFloats, let shown, let placement else { return }
        #if KIDO_STRESS
        stressEvent("place-window", "")
        #endif
        let seen = Dictionary(uniqueKeysWithValues: shown.visible.root.panes.map { ($0.id, $0) })
        var changed = false
        for entry in displayedEntries where !entry.chrome.isHidden {
            let id = entry.view.pane
            guard let pane = shown.layout.root.panes.first(where: { $0.id == id && $0.layer != .tiled }) ?? seen[id] else { continue }
            let view = entry.view, chrome = entry.chrome
            let host = pane.layer != .tiled ? entry.host : nil
            let previous = (chrome.frame, host?.rect)
            place(chrome, view, pane.geometry, placement, host: host)
            changed = changed || previous != (chrome.frame, host?.rect)
        }
        for (box, frame) in zip(dividers, shown.visible.root.dividers.map { drawnLine($0, placement, root: shown.visible.root) } + [placement.topLine]) {
            if box.frame != frame { box.frame = frame; changed = true }
        }
        constrainFloats()
        updateFocusTreatment()
        if changed { invalidateCursorRects() }
        sizeClient()
    }

    private func placeFloat(_ id: PaneID, _ placement: PaneLayout) {
        guard let pane = shown?.layout.root.panes.first(where: { $0.id == id && $0.layer != .tiled }),
              let entry = displayed(id), let host = floatWindows[id],
              host.rect != floatFrame(pane.geometry, placement, host) else { return }
        place(entry.chrome, entry.view, pane.geometry, placement, host: host)
        host.invalidateCursorRects(for: host.content)
        #if KIDO_STRESS
        stressEvent("place-float", id.description)
        #endif
    }

    private func drawnLine(_ divider: Divider, _ placement: PaneLayout, root: PaneGeometry.Node) -> CGRect {
        let geometry: Geometry = switch root {
        case .pane(let pane): pane.geometry
        case .split(_, let geometry, _): geometry
        }
        let g = divider.geometry
        var line = placement.line(divider, pixel: pixel)
        if divider.direction == .leftRight {
            if g.y + g.height == geometry.y + geometry.height { line.size.height = bounds.maxY - line.minY }
        } else {
            let right = g.x + g.width == geometry.x + geometry.width ? bounds.maxX : line.maxX
            if g.x == geometry.x { line.origin.x = bounds.minX }
            line.size.width = right - line.minX
        }
        return line
    }

    func updateFocusTreatment(forcePaper: Bool = false) {
        let entries = displayedEntries
        let multiple = entries.filter { !$0.chrome.isHidden && $0.view.transparentPaper }.count > 1
        let mainKey = (window as? OwnerWindow)?.isInputWindow != false
        let focusedPane = OwnerWindow.focusedPane
        for entry in entries {
            let pane = entry.view, chrome = entry.chrome
            pane.syncFocus()
            let tiled = pane.transparentPaper
            let focused = pane === focusedPane
            let shifted = tiled && (!mainKey || multiple && !focused)
            chrome.treatment = !tiled && !focused ? .overlay : .plain
            chrome.runtimeFocused = focused
            pane.runtimeFocused = focused
            let changed = shifted != pane.shiftedBackground
            if changed { pane.shiftedBackground = shifted }
            else if forcePaper { pane.updatePaper() }
            if changed || forcePaper { backings[chrome.pane]?.fillColor = pane.paperColor }
        }
    }

    // A pane that gains or loses its mark gains or loses the stripe's band, which places the window again. A
    // change of colour, state or name only redraws the pane's stripe and pill.
    func freezeFloatOrigins() {
        for (id, host) in floatWindows {
            if case .layout = host.position, let point = layoutPoint(id) {
                host.position = .local(frame: host.frame.insetBy(dx: FloatWindow.margin, dy: FloatWindow.margin), sent: point)
            }
        }
    }

    private func updateFloatIdentity(_ view: PaneView, host: FloatWindow?) {
        if let host, case .floats(let id) = content { host.title = session?.floatTitle(view.pane, id) ?? "" }
    }

    func refreshFloatIdentity() {
        for entry in displayedEntries { updateFloatIdentity(entry.view, host: entry.host) }
    }

    func refreshFloats() {
        guard hasFloats || !hostWindows.isEmpty else { return }
        needsReconcile = true
        if hot || hasFloats && session?.ownsFloats() != false { relayout() }
    }

    func marksChanged(_ changed: Set<PaneID>, banded: Bool) {
        if banded { return place() }
        for slot in displayedEntries where changed.contains(slot.view.pane) {
            let mark = session?.marks[slot.view.pane]
            slot.chrome.runtimeMark = mark
            slot.view.runtimeMark = mark
        }
    }

    private func place(_ chrome: PaneChrome, _ view: PaneView, _ g: Geometry, _ placement: PaneLayout, host: FloatWindow?) {
        let floating = host != nil
        chrome.kind = floating ? .floating : .tiled
        updateFloatIdentity(view, host: host)
        let mark = session?.marks[view.pane]
        view.runtimeMark = mark
        chrome.runtimeMark = mark
        let frame: CGRect, grid: CGRect, content: CGRect, insets: PaneLayout.RenderInsets
        if floating {
            let rect = floatFrame(g, placement, host)
            if let host { positionHost(host, rect) }
            frame = CGRect(x: FloatWindow.margin, y: FloatWindow.margin, width: rect.width, height: rect.height)
            grid = placement.floatGrid(g, band: chrome.stripe).offsetBy(dx: frame.minX, dy: frame.minY)
            content = grid
            insets = .init()
        } else {
            let tiled = placement.tiled(g, alternate: view.alternate, band: chrome.stripe)
            (frame, grid, content, insets) = (tiled.chrome, tiled.grid, tiled.content, tiled.insets)
        }
        if chrome.frame != frame { chrome.frame = frame; view.needsLayout = true }
        if backings[chrome.pane]?.frame != frame { backings[chrome.pane]?.frame = frame }
        for overlay in view.chromeViews where overlay.superview !== chrome { chrome.addSubview(overlay); view.needsLayout = true }
        if let toolbar, toolbar.superview === chrome {
            update(toolbar, chrome, view)
        }
        if case .terminal(let terminal) = view.paneContent { terminal.setRenderInsets(insets, paneView: view) }
        if view.frame != content { view.frame = content }
        chrome.content = content.offsetBy(dx: -frame.minX, dy: -frame.minY)
        if floating { host?.content.grid = grid }
        if floating || content.minY < placement.topLine.maxY {
            let mask = view.layer?.mask as? CAShapeLayer ?? CAShapeLayer()
            let rect = floating
                ? chrome.bounds.offsetBy(dx: chrome.frame.minX - grid.minX, dy: grid.maxY - chrome.frame.maxY)
                : CGRect(x: 0, y: 0, width: content.width, height: max(0, content.maxY - placement.topLine.maxY))
            if !floating || mask.path?.boundingBoxOfPath != rect {
                mask.path = floating
                    ? CGPath(roundedRect: rect, cornerWidth: FloatWindow.radius, cornerHeight: FloatWindow.radius, transform: nil)
                    : CGPath(rect: rect, transform: nil)
            }
            if view.layer?.mask !== mask { view.layer?.mask = mask }
        } else if view.layer?.mask != nil { view.layer?.mask = nil }
        if case .terminal(let terminal) = view.paneContent {
            let scroller = terminal.scroller
            if scroller.superview !== chrome { chrome.addSubview(scroller, positioned: .below, relativeTo: nil) }
            scroller.select = view.onSelect
            let scrollerFrame = CGRect(x: max(0, chrome.bounds.maxX - 12),
                                       y: chrome.content.minY, width: 12, height: chrome.content.height)
            if scroller.frame != scrollerFrame { scroller.frame = scrollerFrame }
        }
    }

    private func update(_ toolbar: PaneToolbar, _ chrome: PaneChrome, _ view: PaneView) {
        if toolbar.frame != chrome.toolbarFrame { toolbar.frame = chrome.toolbarFrame }
        toolbar.update(command: { command in
            switch command { case .float: break; default: view.onSelect() }
            view.onCommand(command)
        }, zoomed: zoomed, canZoom: view.canZoom(), canDrag: session?.canDrag(view.pane) == true,
                       floatState: view.floatState(), drag: { [weak self, pane = chrome.pane] in self?.beginDrag(pane, $0) },
                       dock: { [weak self, pane = chrome.pane] in self?.beginDock(pane, $0) })
    }

    private func hover(_ chrome: PaneChrome, _ point: NSPoint?) {
        guard !isHidden || floatWindows[chrome.pane]?.content.isHidden == false else { return }
        let show = point.map { chrome.hotZone.contains($0) } ?? false
        let entry = displayed(chrome.pane)
        for view in displayedPanes { view.toolbarShown = show && view === entry?.view }
        if show, let view = entry?.view {
            let toolbar = self.toolbar ?? PaneToolbar(runtime: runtime)
            self.toolbar = toolbar
            if toolbar.superview !== chrome {
                let find = chrome.subviews.first { $0 is PaneFind }
                chrome.addSubview(toolbar, positioned: find == nil ? .above : .below, relativeTo: find)
            }
            update(toolbar, chrome, view)
        }
        guard let toolbar, toolbar.superview === chrome else { return }
        NSAnimationContext.runAnimationGroup { context in
            context.duration = Self.toolbarFadeDuration
            #if KIDO_VISUAL
            context.completionHandler = { MainActor.assumeIsolated { toolbar.visualAnimationsEnded += 1 } }
            #endif
            toolbar.animator().alphaValue = show ? 1 : 0
        }
        invalidateCursorRects()
    }

    private var pixel: CGFloat { 1 / (window?.backingScaleFactor ?? 2) }

    private var placement: PaneLayout? {
        guard let shown, let cell = session?.cell, cell.width > 0, cell.height > 0 else { return nil }
        switch content {
        case .window: return PaneLayout(root: shown.visible.root, bounds: bounds, cell: cell, pixel: pixel)
        case .floats: return PaneLayout(viewport: bounds, cell: cell, pixel: pixel)
        }
    }

    func cellChanged() {
        if isHidden, case .window = content { return }
        if hot { place() }
        sizeClient()
    }

    private func makePane(_ id: PaneID) -> PaneView? {
        guard let view = session?.makePane(id) else { return nil }
        bindPane(view)
        return view
    }

    private func bindPane(_ view: PaneView) {
        let id = view.pane
        view.onSelect = { [weak self] in
            guard let self else { return }
            session?.selectPane(id)
            if id == active { raisedFor = nil; raiseActiveFloat() }
        }
        view.cursorHost = self
        view.onAlternateChange = { [weak self] in self?.place() }
        view.onCapsuleChange = { [weak self] in self?.place(); self?.invalidateCursorRects() }
    }

    private func adoptParked(_ id: PaneID) {
        guard retainedPaneViews[id] == nil, let parked = session?.unpark(id) else { return }
        adopt(id, view: parked.view, chrome: parked.chrome)
    }

    private func box(_ frame: CGRect, fill: NSColor) -> NSBox {
        let box = NSBox(frame: frame)
        box.boxType = .custom
        box.titlePosition = .noTitle
        box.borderWidth = 0
        box.fillColor = fill
        return box
    }

    private var zoomed: Bool { windowID.map { session?.zoomed($0) == true } ?? false }

    private enum Edge { case left, right, top, bottom }
    private enum DropZone {
        case centre(PaneID)
        case pane(PaneID, Edge)
        case window(PaneID, Edge)
    }
    private enum FloatGesture {
        case move
        case newWindow
        case resize(NSCursor.FrameResizePosition)

        var isMove: Bool { if case .resize = self { false } else { true } }
    }
    private enum Route {
        case own
        case sidebar(over: WindowID?)
        case arrived(WindowID, over: WindowID?)

        var destination: WindowID? { if case .arrived(let id, _) = self { id } else { nil } }
        var over: WindowID? { switch self { case .own: nil; case .sidebar(let id), .arrived(_, let id): id } }
        func hovering(_ window: WindowID?) -> Route {
            if let destination { .arrived(destination, over: window) } else { .sidebar(over: window) }
        }
    }
    private enum Zones { case own, arrival }
    private enum Source {
        case tiled(grip: CGFloat)
        case float(shown: WindowID?)
    }
    private enum PaneDrag {
        case pane(PaneID, NSPoint, source: Source, route: Route)
        case floating(Pane, NSPoint, CGRect, FloatGesture, resting: FloatWindow.Position)
    }
    private struct DragInput {
        var point: NSPoint
        var up: Bool
        var flags: NSEvent.ModifierFlags
    }
    var springLoading: Bool { if case .pane(_, _, _, .arrived) = paneDrag { true } else { false } }
    var movingFloat: PaneID? {
        switch paneDrag {
        case .floating(let pane, _, _, let gesture, _) where gesture.isMove: pane.id
        case .pane(let id, _, .float, _): id
        default: nil
        }
    }
    var movingFloatHost: FloatWindow? { movingFloat.flatMap { floatWindows[$0] } }
    var dockingFloat: Bool { if case .pane(_, _, .float, _) = paneDrag { true } else { false } }
    func dockSourceCovers(_ screen: NSPoint) -> Bool {
        guard case .pane(let id, _, .float, _) = paneDrag, let host = floatWindows[id] else { return false }
        return host.convertToScreen(host.content.convert(host.content.chrome, to: nil)).contains(screen)
    }
    private var paneDrag: PaneDrag?
    private var lastInput: DragInput?
    private var dragStarted = false
    private var gripMonitor: Any?
    private var routeMonitor: Any?
    private var claimed: Reorder?
    private var dragWindow: NSWindow?
    private var dragSource: NSWindow?
    private var ghostWindow: NSWindow?
    private var spring: Timer?
    private var sidebarScroll: Timer?
    private var chipWindow: NSWindow?
    private var ghostRect: CGRect? { didSet { if ghostRect != oldValue { updateGhostWindow() } } }
    #if KIDO_STRESS
    var stressEvent: (String, String) -> Void = { _, _ in }
    var stressFloats: [(pane: Pane, frame: CGRect, free: Bool)] {
        guard let placement else { return [] }
        return (shown?.visible.root.panes ?? []).filter { $0.layer != .tiled }.map {
            ($0, floatFrame($0.geometry, placement, floatWindows[$0.id]), floatWindows[$0.id]?.position != .layout)
        }
    }
    #endif
    private var lastFloatEdit: KoSchema.Edit?
    private var stacked: [PaneID] = []

    private func screenPoint(_ event: NSEvent) -> NSPoint {
        (event.window ?? window)?.convertPoint(toScreen: event.locationInWindow) ?? event.locationInWindow
    }

    private func viewPoint(_ screen: NSPoint) -> NSPoint {
        window.map { convert($0.convertPoint(fromScreen: screen), from: nil) } ?? screen
    }

    private func screenRect(_ rect: CGRect) -> CGRect {
        window?.convertToScreen(convert(rect, to: nil)) ?? rect
    }

    private func viewRect(_ rect: CGRect) -> CGRect {
        window.map { convert($0.convertFromScreen(rect), from: nil) } ?? rect
    }

    private func input(_ event: NSEvent) -> DragInput {
        DragInput(point: screenPoint(event), up: event.type == .leftMouseUp, flags: event.modifierFlags)
    }

    func take(_ pane: PaneID) -> (view: PaneView, chrome: PaneChrome)? {
        guard let record = retainedPaneViews.removeValue(forKey: pane) else { return nil }
        cancelDrag()
        displayedPaneIDs.remove(pane)
        record.host?.detach()
        if toolbar?.superview === record.chrome { toolbar = nil }
        record.view.removeFromSuperview()
        record.chrome.removeFromSuperview()
        needsReconcile = true
        return (record.view, record.chrome)
    }

    func adopt(_ pane: PaneID, view: PaneView, chrome: PaneChrome) {
        bindPane(view)
        if let moved = chrome.subviews.compactMap({ $0 as? PaneToolbar }).first {
            if paneDrag != nil { moved.removeFromSuperview() } else {
                toolbar?.removeFromSuperview()
                toolbar = moved
            }
        }
        retainedPaneViews[pane] = RetainedPane(view: view, chrome: chrome)
        needsReconcile = true
    }

    func takeFloatHosts() -> (hosts: [PaneID: FloatWindow], memory: [PaneID: FloatMemory]) {
        cancelDrag()
        let hosts = Dictionary(uniqueKeysWithValues: retainedPaneViews.compactMap { id, record in record.host.map { (id, $0) } })
        for (id, host) in hosts {
            retainedPaneViews[id]?.host = nil
            (host.delegate as? WindowOwner)?.floatClosing(host)
            host.alphaValue = 1
            if let point = layoutPoint(id) {
                host.position = .local(frame: host.frame.insetBy(dx: FloatWindow.margin, dy: FloatWindow.margin), sent: point)
            }
            host.content.show([])
            host.content.logical = nil
            host.becameKey = {}
            host.focusChanged = { _, _ in }
        }
        let memory = remembered
        remembered = [:]
        needsReconcile = true
        return (hosts, memory)
    }

    func adoptFloatHosts(_ state: (hosts: [PaneID: FloatWindow], memory: [PaneID: FloatMemory])) {
        remembered.merge(state.memory) { _, next in next }
        for (id, host) in state.hosts {
            adoptParked(id)
            if retainedPaneViews[id] == nil {
                guard let view = makePane(id) else { host.detach(); continue }
                if let client = session?.client { view.attach(client) }
                retainedPaneViews[id] = RetainedPane(view: view, chrome: PaneChrome(pane: id, runtime: runtime))
            }
            retainedPaneViews[id]?.host?.detach()
            retainedPaneViews[id]?.host = host
            bindHost(host, pane: id)
        }
        needsReconcile = true
        relayout()
    }

    func constrainFloats() {
        guard let window else { return }
        let screens = NSScreen.screens.map { (frame: $0.frame, visible: $0.visibleFrame) }
        for (id, host) in floatWindows {
            let actual = host.frame.insetBy(dx: FloatWindow.margin, dy: FloatWindow.margin)
            let frame: CGRect, moved: (CGRect) -> FloatWindow.Position
            switch host.position {
            case .dragging, .awaitingDock: continue
            case .layout:
                guard let sent = layoutPoint(id) else { continue }
                (frame, moved) = (actual, { .local(frame: $0, sent: sent) })
            case .local(let stored, let sent):
                let size = layoutPane(id).flatMap { pane in placement.map { floatFrame(pane.geometry, $0, nil).size } } ?? actual.size
                (frame, moved) = (CGRect(origin: stored.origin, size: size), { .local(frame: $0, sent: sent) })
            case .awaitingMove(let stored, let sent): (frame, moved) = (stored, { .awaitingMove(frame: $0, sent: sent) })
            }
            let next = FloatWindow.reachable(frame, screens: screens, fallback: window.screen?.visibleFrame)
            guard next != actual else { continue }
            host.position = moved(next)
            host.rect = viewRect(next)
            host.setFrame(next.insetBy(dx: -FloatWindow.margin, dy: -FloatWindow.margin), display: false)
        }
    }

    private func bindHost(_ host: FloatWindow, pane id: PaneID) {
        host.delegate = window?.delegate
        host.content.logical = self
        host.content.pane = id
        host.content.handles.foreground = runtime.foreground
        host.appearance = window?.appearance
        host.focusChanged = { [weak self] old, next in self?.session?.hostFocusChanged(old, next) }
        host.becameKey = { [weak self] in self?.floatBecameKey(id) }
    }

    private func makeHost(_ id: PaneID, from state: FloatMemory?) -> FloatWindow {
        let host = FloatWindow(owner: window?.delegate)
        bindHost(host, pane: id)
        switch state {
        case .popping(let frame, let sent):
            host.position = .awaitingMove(frame: frame, sent: sent)
        case .refloating(let frame, _, _, let sent):
            host.position = .local(frame: frame, sent: layoutPoint(id) ?? sent)
        case .docked, nil: break
        }
        remembered.removeValue(forKey: id)
        return host
    }

    func floatAgainEdit(_ id: PaneID) -> KoSchema.Edit? {
        guard case .docked(let frame, let cols, let rows)? = remembered[id], let placement else { return nil }
        let size = placement.frame(Geometry(x: 0, y: 0, width: cols, height: rows)).size
        let geometry = wire(viewRect(CGRect(origin: frame.origin, size: size)), placement)
        remembered[id] = .refloating(frame: frame, cols: cols, rows: rows, sent: geometry.point)
        return .float(KoSchema.EditFloat(cellPx: session?.cellPixels, cols: cols, pane: id, rows: rows, x: geometry.point.x, y: geometry.point.y))
    }

    private func floatBecameKey(_ id: PaneID) {
        guard let entry = displayed(id), let host = floatWindows[id] else { return }
        if PaneView.owner(host.firstResponder) == nil { _ = host.makeFirstResponder(entry.view.inputResponder) }
        session?.selectPane(entry.view.pane)
        updateFocusTreatment()
    }

    func syncHosts() {
        let hosts = floatWindows
        let floats = (shown?.layout.root.panes ?? []).compactMap { pane -> (z: Int, id: PaneID)? in
            if case .floating(let z) = pane.layer { (z, pane.id) } else { nil }
        }.sorted { $0.z < $1.z }
        let wanted = Set(floats.map(\.id))
        let open = session?.ownsFloats() != false && session?.outageBannerVisible() != true
        var changed = false
        for (id, host) in hosts where !wanted.contains(id) { changed = host.present(false) || changed }
        for pane in floats {
            if let host = hosts[pane.id] { changed = host.present(open && displayed(pane.id)?.view.isHidden == false) || changed }
        }
        let order = floats.map(\.id)
        guard changed || order != stacked else { return }
        stacked = order
        if let active, let host = hosts[active], !host.content.isHidden { host.raise() }
    }

    private func positionHost(_ host: FloatWindow, _ rect: CGRect) {
        host.rect = rect
        host.content.chrome = CGRect(x: FloatWindow.margin, y: FloatWindow.margin, width: rect.width, height: rect.height)
        guard window != nil else { return }
        let frame = screenRect(rect).insetBy(dx: -FloatWindow.margin, dy: -FloatWindow.margin)
        if host.frame != frame { host.setFrame(frame, display: false) }
    }

    private func floatFrame(_ geometry: Geometry, _ placement: PaneLayout, _ host: FloatWindow?) -> CGRect {
        let canonical = placement.clamp(placement.frame(geometry))
        switch host?.position ?? .layout {
        case .layout: return canonical
        case .dragging(let frame, _), .awaitingMove(let frame, _), .awaitingDock(let frame): return viewRect(frame)
        case .local(let frame, _): return viewRect(CGRect(origin: frame.origin, size: canonical.size))
        }
    }

    private func layoutPane(_ id: PaneID) -> Pane? { shown?.layout.root.panes.first { $0.id == id } }

    private func wire(_ frame: CGRect, _ placement: PaneLayout) -> (width: Int, height: Int, point: CellPoint) {
        let g = placement.floatGeometry(frame)
        let width = min(g.width, Int(placement.client.width)), height = min(g.height, Int(placement.client.height))
        return (width, height, CellPoint(x: min(max(0, g.x), Int(placement.client.width) - width),
                                        y: min(max(0, g.y), Int(placement.client.height) - height)))
    }

    private func layoutPoint(_ id: PaneID) -> CellPoint? {
        layoutPane(id).flatMap { $0.layer == .tiled ? nil : CellPoint(x: $0.geometry.x, y: $0.geometry.y) }
    }

    private func releaseMovedFloats() {
        for (id, host) in floatWindows {
            guard case .local(_, let sent) = host.position, let point = layoutPoint(id) else { continue }
            if point != sent { host.position = .layout }
        }
    }

    private func limit(_ frame: CGRect, _ edge: PaneLayout.ResizeEdge?, _ placement: PaneLayout) -> CGRect {
        let area = placement.floatingBounds
        var r = frame
        if r.width > area.width { if edge?.left == true { r.origin.x = r.maxX - area.width }; r.size.width = area.width }
        if r.height > area.height { if edge?.top == true { r.origin.y = r.maxY - area.height }; r.size.height = area.height }
        return r
    }

    func editsSettled() {
        defer { if !defersRestore { displayedPanes.forEach { $0.endResizeIntent() } } }
        for (id, memory) in remembered {
            switch memory {
            case .popping: remembered.removeValue(forKey: id)
            case .refloating(let frame, let cols, let rows, _): remembered[id] = .docked(frame: frame, cols: cols, rows: rows)
            case .docked: break
            }
        }
        for (id, host) in floatWindows {
            switch host.position {
            case .awaitingMove(let frame, let sent):
                host.position = layoutPoint(id) == sent ? .local(frame: frame, sent: sent) : .layout
                #if KIDO_STRESS
                stressEvent(host.position == .layout ? "free-frame-dropped" : "free-frame-kept", id.description)
                #endif
            case .awaitingDock:
                host.position = .layout
                host.alphaValue = 1
            case .layout, .dragging, .local: break
            }
            if let placement { placeFloat(id, placement) }
        }
        constrainFloats()
    }

    private func sendFloat(_ edit: KoSchema.Edit, _ pane: PaneID) {
        guard edit != lastFloatEdit else { return }
        lastFloatEdit = edit
        session?.edit(edit, .float(pane))
    }

    private func continuedPress(_ event: NSEvent) -> Bool {
        if event.type == .keyDown { cancelDrag() }
        else if event.type != .leftMouseDown { updateDrag(input(event)) }
        else if paneDrag != nil { cancelDrag() }
        else { return false }
        return true
    }

    func beginDock(_ id: PaneID, _ event: NSEvent) {
        if continuedPress(event) { return }
        guard shown?.layout.root.panes.contains(where: { $0.id == id && $0.layer != .tiled }) == true,
              let host = floatWindows[id], session?.canDrag(id) == true else { return }
        endDrag()
        guard claimPaneDrag() else { return }
        dragSource = event.window ?? window
        displayed(id)?.view.onSelect()
        #if KIDO_STRESS
        stressEvent("drag-started", id.description)
        #endif
        paneDrag = .pane(id, screenPoint(event), source: .float(shown: session?.shown?.windowID), route: .sidebar(over: nil))
        monitorRoute()
        dragSource?.makeFirstResponder(host.content)
    }

    private func monitorRoute() {
        routeMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDragged, .leftMouseUp, .leftMouseDown, .flagsChanged, .keyDown]) { [weak self] event in
            guard let self else { return event }
            switch event.type {
            case .leftMouseDragged, .leftMouseUp: updateDrag(self.input(event))
            case .leftMouseDown: cancelDrag()
            case .keyDown where event.keyCode == 53: cancelDrag()
            case .flagsChanged:
                if let last = lastInput { updateDrag(DragInput(point: last.point, up: false, flags: event.modifierFlags)) }
            default: return event
            }
            return nil
        }
    }

    func beginDrag(_ pane: PaneID, _ event: NSEvent) {
        if continuedPress(event) { return }
        guard let pane = shown?.layout.root.panes.first(where: { $0.id == pane && $0.layer != .tiled }) ?? shown?.visible.root.panes.first(where: { $0.id == pane }),
              session?.canDrag(pane.id) == true else { return }
        endDrag()
        guard claimPaneDrag() else { return }
        dragSource = event.window ?? window
        if pane.layer != .tiled { displayed(pane.id)?.view.onSelect() }
        #if KIDO_STRESS
        stressEvent("drag-started", pane.id.description)
        #endif
        gripMonitor = NSEvent.addLocalMonitorForEvents(matching: [.flagsChanged, .keyDown, .leftMouseDown, .leftMouseDragged, .leftMouseUp]) { [weak self] event in
            guard let self else { return event }
            switch event.type {
            case .flagsChanged:
                if let last = lastInput { updateDrag(DragInput(point: last.point, up: false, flags: event.modifierFlags)) }
            case .leftMouseDown where movingFloat != nil, .keyDown where movingFloat != nil && event.keyCode == 53:
                cancelDrag()
                return nil
            case .leftMouseDragged where movingFloat != nil, .leftMouseUp where movingFloat != nil:
                updateDrag(input(event))
                return nil
            default: break
            }
            return event
        }
        switch pane.layer {
        case .tiled:
            let chrome = displayed(pane.id)?.chrome
            paneDrag = .pane(pane.id, screenPoint(event), source: .tiled(grip: (chrome?.toolbarFrame.minX ?? 0) + 16), route: .own)
        case .floating:
            guard let placement, let host = floatWindows[pane.id] else { return endDrag() }
            let frame = floatFrame(pane.geometry, placement, host)
            paneDrag = .floating(pane, screenPoint(event), frame, .move, resting: host.position)
            host.position = .dragging(frame: screenRect(frame), sent: nil)
            dragSource?.makeFirstResponder(host.content)
        }
    }

    func beginEdgeResize(_ id: PaneID, _ edge: NSCursor.FrameResizePosition, _ event: NSEvent) {
        endDrag()
        guard let placement, let host = floatWindows[id], let pane = shown?.layout.root.panes.first(where: { $0.id == id && $0.layer != .tiled }),
              claimPaneDrag() else { return }
        dragSource = event.window ?? window
        let frame = floatFrame(pane.geometry, placement, host)
        paneDrag = .floating(pane, screenPoint(event), frame, .resize(edge), resting: host.position)
        host.position = .dragging(frame: screenRect(frame), sent: nil)
        displayed(id)?.view.beginResizeIntent()
        #if KIDO_STRESS
        stressEvent("edge-resize-started", id.description)
        #endif
        displayed(id)?.view.onSelect()
        dragSource?.makeFirstResponder(host.content)
    }

    func continueDrag(_ event: NSEvent) {
        if paneDrag != nil { updateDrag(input(event)) }
    }

    @objc func cancelDrag() {
        guard paneDrag != nil || drag != nil else { return }
        let restore: WindowID? = switch paneDrag {
        case .pane(_, _, .tiled, .sidebar), .pane(_, _, .tiled, .arrived): windowID
        case .pane(_, _, .float(let shown), _): shown == session?.shown?.windowID ? nil : shown
        default: nil
        }
        let keepingFocus = dockingFloat
        endDrag(); place()
        if let restore { session?.restoreWindowAfterDrag(restore, keepingFocus: keepingFocus) }
    }

    func invalidateCursorRects() {
        if paneDrag == nil {
            window?.invalidateCursorRects(for: self)
            hostWindows.forEach { $0.invalidateCursorRects(for: $0.content) }
        }
    }

    func invalidateCursorRects(for pane: PaneView) {
        guard paneDrag == nil, let physical = pane.window else { return }
        if let host = physical as? FloatWindow { host.invalidateCursorRects(for: host.content) } else { physical.invalidateCursorRects(for: self) }
    }

    private func claimPaneDrag() -> Bool {
        guard let reorder = session?.reorder, reorder.claim(.pane) else { return false }
        claimed = reorder
        return true
    }

    private func updateGhostWindow() {
        guard let rect = ghostRect, let window else {
            ghostWindow.map { $0.parent?.removeChildWindow($0); $0.orderOut(nil); $0.contentView = nil; $0.close() }
            ghostWindow = nil
            return
        }
        let ghost = ghostWindow ?? GhostWindow(contentView: ghostView)
        ghostWindow = ghost
        ghost.setFrame(screenRect(rect), display: false)
        ghostView.ghost = CGRect(origin: .zero, size: rect.size)
        if window.isVisible {
            if ghost.parent !== window {
                window.addChildWindow(ghost, ordered: .above)
                ghost.orderFront(nil)
            }
        }
    }

    private weak var floatDropView: WindowView?

    private func endDrag() {
        guard paneDrag != nil || drag != nil else { return }
        spring?.invalidate()
        spring = nil
        updateSidebarScroll(false)
        if let chipWindow { chipWindow.parent?.removeChildWindow(chipWindow) }
        chipWindow?.orderOut(nil)
        chipWindow?.close()
        chipWindow = nil
        session?.paneDragMarks(nil)
        floatDropView?.preview.rect = nil
        floatDropView = nil
        claimed?.release(.pane)
        claimed = nil
        let target = dragWindow ?? window
        let movedFloat = movingFloatHost
        if case .floating(_, _, _, .newWindow, _) = paneDrag, let movedFloat, case .dragging = movedFloat.position { movedFloat.alphaValue = 1 }
        let responder: PaneView? = switch paneDrag {
        case .floating(let pane, _, _, _, _): displayed(pane.id)?.view
        case .pane(let id, _, .float, _): displayed(id)?.view
        default: nil
        }
        if case .pane(let id, _, .float, _) = paneDrag { floatWindows[id]?.alphaValue = 1 }
        if let dragWindow {
            if !background { NSCursor.pop() }
            dragWindow.enableCursorRects()
            self.dragWindow = nil
        }
        if case .floating(let pane, _, _, _, let resting)? = paneDrag, let host = floatWindows[pane.id], case .dragging(let frame, let sent) = host.position {
            host.position = sent.map { .awaitingMove(frame: frame, sent: $0) } ?? resting
            if sent != nil, let placement { placeFloat(pane.id, placement); constrainFloats() }
        }
        let sentMove = floatWindows.values.contains { if case .awaitingMove = $0.position { true } else { false } }
        paneDrag = nil
        lastInput = nil
        dragSource = nil
        dragStarted = false
        gripMonitor.map(NSEvent.removeMonitor)
        gripMonitor = nil
        routeMonitor.map(NSEvent.removeMonitor)
        routeMonitor = nil
        finishDividerDrag()
        lastFloatEdit = nil
        preview.rect = nil
        ghostRect = nil
        target?.invalidateCursorRects(for: self)
        invalidateCursorRects()
        if sentMove, session?.editing() != true { editsSettled() }
        if !defersRestore { displayedPanes.forEach { $0.endResizeIntent() } }
        if let responder, let host = responder.window { host.makeFirstResponder(responder.inputResponder) }
        else { focusActive(force: true) }
        if let movedFloat { session?.floatMoveEnded(movedFloat) }
    }

    private func updateSidebarScroll(_ active: Bool) {
        guard active else {
            sidebarScroll?.invalidate()
            sidebarScroll = nil
            return
        }
        guard sidebarScroll == nil else { return }
        let timer = Timer(timeInterval: 1.0 / 60, repeats: true) { [weak self] timer in
            guard let self else { timer.invalidate(); return }
            MainActor.assumeIsolated {
                guard let input = self.lastInput else { self.updateSidebarScroll(false); return }
                self.updateDrag(input, motion: .step)
            }
        }
        sidebarScroll = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    func recheckSidebarDrag() {
        guard dragStarted, let input = lastInput, !input.up else { return }
        switch paneDrag {
        case .pane, .floating(_, _, _, .move, _), .floating(_, _, _, .newWindow, _): updateDrag(input, motion: .refresh)
        default: break
        }
    }

    private func updateDrag(_ input: DragInput, motion: PaneDropMotion = .probe) {
        guard let paneDrag else { return }
        lastInput = input
        if case .floating(let pane, let origin, let initial, let gesture, let resting) = paneDrag {
            let cursorEdge: NSCursor.FrameResizePosition? = if case .resize(let position) = gesture { position } else { nil }
            let edge = cursorEdge?.layoutEdge
            guard let placement, let host = floatWindows[pane.id] else { cancelDrag(); return }
            let dx = input.point.x - origin.x
            let dy = origin.y - input.point.y
            if edge == nil, !dragStarted, hypot(dx, dy) < 4 {
                if input.up { endDrag() }
                return
            }
            dragStarted = true
            if dragWindow == nil, let source = dragSource ?? window {
                let cursor = cursorEdge.map { NSCursor.frameResize(position: $0, directions: .all) } ?? .closedHand
                source.disableCursorRects()
                if !background { cursor.push() }
                dragWindow = source
            }
            if gesture.isMove, let session {
                let offer = session.paneDragOffer(pane.id, content, .float)
                let place = session.paneDrop(convert(viewPoint(input.point), to: nil), pane.id, .float, offer.newWindow, input.up ? .probe : motion)
                updateSidebarScroll(place.scrolls && !input.up)
                if case .newWindow(let edit, let label, _) = place {
                    session.paneDragMarks(offer.marks(.newWindow))
                    updateChip(at: input.point, source: pane.id, label: label)
                    if case .move = gesture {
                        floatDropView?.preview.rect = nil
                        floatDropView = nil
                        self.paneDrag = .floating(pane, origin, initial, .newWindow, resting: resting)
                        host.alphaValue = 0
                        if chipWindow?.isVisible == true { chipWindow?.order(.above, relativeTo: host.windowNumber) }
                    }
                    if !background { NSCursor.closedHand.set() }
                    if input.up {
                        host.position = .awaitingDock(frame: screenRect(host.rect))
                        endDrag()
                        session.editSelecting(edit)
                    }
                    return
                }
                if case .newWindow = gesture {
                    self.paneDrag = .floating(pane, origin, initial, .move, resting: resting)
                    host.alphaValue = 1
                    chipWindow?.orderOut(nil)
                } else if motion != .probe {
                    session.paneDragMarks(offer.marks())
                    return
                }
                session.paneDragMarks(offer.marks())
            }
            var frame = initial
            if edge == nil { frame.origin.x += dx; frame.origin.y += dy }
            else {
                let minimum = placement.frame(Geometry(x: 0, y: 0, width: 2, height: 2)).size
                if edge?.right == true { frame.size.width = max(minimum.width, initial.width + dx) }
                if edge?.bottom == true { frame.size.height = max(minimum.height, initial.height + dy) }
                if edge?.left == true { frame.size.width = max(minimum.width, initial.width - dx); frame.origin.x = initial.maxX - frame.width }
                if edge?.top == true { frame.size.height = max(minimum.height, initial.height - dy); frame.origin.y = initial.maxY - frame.height }
            }
            frame = limit(frame, edge, placement)
            var sent: CellPoint?
            if case .dragging(_, let before) = host.position { sent = before }
            let geometry = wire(frame, placement)
            host.position = .dragging(frame: screenRect(frame), sent: sent)
            placeFloat(pane.id, placement)
            let destination: WindowView? = if gesture.isMove, input.flags.contains(.option) {
                session?.floatDropView(input.point, pane.id)
            } else { nil }
            if floatDropView !== destination { floatDropView?.preview.rect = nil }
            floatDropView = destination
            let target = destination?.dropTarget(at: destination?.viewPoint(input.point) ?? .zero, source: pane.id, zones: .arrival)
            destination?.preview.rect = target?.rect
            if let target, let destination, let windowID = destination.windowID, input.up {
                host.position = .awaitingDock(frame: screenRect(frame))
                let edit = dropEdit(target.zone, pane.id, windowID)
                #if KIDO_STRESS
                stressEvent("drag-completed", "\(edit)")
                #endif
                session?.dockFloat(edit, destination, nil)
                endDrag()
                return
            }
            if target == nil, edge != nil || input.up, dx != 0 || dy != 0 || lastFloatEdit != nil {
                let moves = edge == nil || edge?.left == true || edge?.top == true
                sendFloat(.float(KoSchema.EditFloat(
                    cellPx: session?.cellPixels, cols: edge == nil ? nil : geometry.width, pane: pane.id, rows: edge == nil ? nil : geometry.height,
                    x: moves ? geometry.point.x : nil, y: moves ? geometry.point.y : nil)), pane.id)
                host.position = .dragging(frame: screenRect(frame), sent: moves ? geometry.point : layoutPoint(pane.id))
            }
            if input.up { endDrag() }
            return
        }
        guard case .pane(let source, let origin, let kind, var route) = paneDrag else { return }
        let point = viewPoint(input.point)
        if hypot(input.point.x - origin.x, input.point.y - origin.y) >= 4 { dragStarted = true }
        let moved = dragStarted
        let dropRoute = PaneDropRoute.pane(arrived: route.destination)
        if case .float = kind {
            guard moved else {
                guard input.up else { return }
                let view = displayed(source)?.view, host = floatWindows[source]
                endDrag()
                // A late selection must not raise the float with an edit behind the dock.
                let position = host?.position
                if let host { awaitDock(host) }
                view?.onCommand(.float)
                if session?.editing() != true, let position { host?.position = position }
                return
            }
            floatWindows[source]?.alphaValue = runtime.chromeTheme.outageAlpha
            if dragWindow == nil, let dragSource {
                dragSource.disableCursorRects()
                if !background { NSCursor.closedHand.push() }
                dragWindow = dragSource
            }
        }
        let offer = moved ? session?.paneDragOffer(source, content, dropRoute) : nil
        let place = session?.paneDrop(convert(point, to: nil), source, dropRoute, offer?.newWindow, input.up ? .probe : motion) ?? .panes
        updateSidebarScroll(place.scrolls && !input.up)
        let allowed = place == .panes
        if moved {
            if dragWindow == nil, let window {
                window.disableCursorRects()
                if !background { NSCursor.closedHand.push() }
                dragWindow = window
            }
            if case .own = route, place != .panes {
                route = .sidebar(over: nil)
                gripMonitor.map(NSEvent.removeMonitor)
                gripMonitor = nil
                monitorRoute()
            }
        }
        if moved {
            if case .own = route { session?.paneDragMarks(offer?.marks()) }
            else if let offer {
                updateSidebarDrag(input, origin: origin, source: kind, route: route, place: place, offer: offer)
                return
            }
        }
        guard case .tiled(let grip) = kind else { return }
        let onSource = displayed(source)?.chrome.frame.contains(point) == true && !input.flags.contains(.option)
        if moved, !background { (allowed ? NSCursor.closedHand : NSCursor.operationNotAllowed).set() }
        var drop = moved && allowed && !onSource ? dropTarget(at: point, source: source, zones: .own) : nil
        var ghost: CGRect?
        let tiled = shown?.visible.root.panes.filter { $0.layer == .tiled } ?? []
        if moved, allowed, !onSource, tiled.count > 1, let placement, drop == nil || input.flags.contains(.option) {
            drop = nil
            let area = paneArea(tiled, placement)
            let chrome = displayed(source)?.chrome.frame ?? .zero
            let minimum = placement.frame(Geometry(x: 0, y: 0, width: 20, height: 6)).size
            let size = CGSize(width: max(minimum.width, min(chrome.width, area.width * 0.6)),
                              height: max(minimum.height, min(chrome.height, area.height * 0.6)))
            let free = CGRect(origin: CGPoint(x: point.x - min(grip, size.width - 16), y: point.y - 14), size: size)
            ghost = free
        }
        if !input.up {
            preview.rect = drop?.rect
            ghostRect = ghost
            return
        }
        endDrag()
        guard let windowID else { return }
        if let ghost, let placement {
            let geometry = wire(ghost, placement)
            session?.floatLayer(of: source)?.remember(source, .popping(frame: screenRect(ghost), sent: geometry.point))
            let edit = KoSchema.Edit.float(KoSchema.EditFloat(cellPx: session?.cellPixels, cols: geometry.width, pane: source, rows: geometry.height, x: geometry.point.x, y: geometry.point.y))
            #if KIDO_STRESS
            stressEvent("drag-completed", "\(edit)")
            #endif
            session?.editSelecting(edit)
        } else if let (zone, _) = drop {
            let edit = dropEdit(zone, source, windowID)
            #if KIDO_STRESS
            stressEvent("drag-completed", "\(edit)")
            #endif
            session?.editSelecting(edit)
        }
    }

    private func updateSidebarDrag(_ input: DragInput, origin: NSPoint, source kind: Source, route: Route, place: PaneDropPlace, offer: PaneDragOffer) {
        var route = route
        let source = offer.pane
        ghostRect = nil
        preview.rect = nil
        var over: WindowID?
        switch place {
        case .rows(let id):
            over = id
            if route.destination == id {
                spring?.invalidate()
                spring = nil
                route = route.hovering(nil)
            } else if route.over != id {
                spring?.invalidate()
                route = route.hovering(id)
                spring = Timer(timeInterval: session?.springLoadDelay ?? 0.6, repeats: false) { [weak self] _ in
                    MainActor.assumeIsolated {
                        guard let self, case .pane(let pane, let origin, let kind, let route) = self.paneDrag, route.over == id else { return }
                        self.spring = nil
                        guard let input = self.lastInput,
                              self.session?.paneDrop(self.convert(self.viewPoint(input.point), to: nil), pane, .pane(arrived: route.destination),
                                                     self.session?.paneDragOffer(pane, self.content, .pane(arrived: route.destination)).newWindow, .probe) == .rows(id) else {
                            self.paneDrag = .pane(pane, origin, source: kind, route: route.hovering(nil))
                            let offer = self.session?.paneDragOffer(pane, self.content, .pane(arrived: route.destination))
                            self.session?.paneDragMarks(offer?.marks(route.destination.map { .panes($0) }))
                            if !background { NSCursor.operationNotAllowed.set() }
                            return
                        }
                        self.paneDrag = .pane(pane, origin, source: kind, route: .arrived(id, over: nil))
                        self.session?.springLoadWindow(id, self.dockingFloat)
                    }
                }
                if let spring { RunLoop.main.add(spring, forMode: .common) }
            }
        case .refuses, .panes, .newWindow, .scrolling:
            spring?.invalidate()
            spring = nil
            route = route.hovering(nil)
        }
        self.paneDrag = .pane(source, origin, source: kind, route: route)
        let destination: WindowView?
        let onSource: Bool
        switch kind {
        case .tiled:
            destination = route.destination.flatMap { session?.windows[$0] } ?? self
            onSource = route.destination == nil && displayed(source)?.chrome.frame.contains(destination?.viewPoint(input.point) ?? .zero) == true
        case .float:
            destination = session?.floatDropView(input.point, source)
            onSource = dockSourceCovers(input.point)
        }
        let drop = place == .panes && !onSource ? destination?.dropTarget(at: destination?.viewPoint(input.point) ?? .zero, source: source, zones: .arrival) : nil
        if floatDropView !== destination { floatDropView?.preview.rect = nil }
        floatDropView = destination
        destination?.preview.rect = drop?.rect
        let label: CGRect? = if case .newWindow(_, let frame, _) = place { frame } else { nil }
        let mark: PaneDragMarks.Target? = if label != nil { .newWindow } else if let over { .rows(over) }
            else if place == .scrolling { nil } else { route.destination.map { .panes($0) } }
        session?.paneDragMarks(offer.marks(mark))
        updateChip(at: input.point, source: source, label: label)
        if !background { (place == .refuses ? NSCursor.operationNotAllowed : NSCursor.closedHand).set() }
        guard input.up else { return }
        let destinationID = destination?.windowID
        switch kind {
        case .tiled:
            endDrag()
            if case .newWindow(let edit, _, _) = place {
                session?.editSelecting(edit)
            } else if let drop, let destinationID {
                session?.editSelecting(dropEdit(drop.zone, source, destinationID))
            } else if let windowID { session?.springLoadWindow(windowID, false) }
        case .float(let shown):
            let host = floatWindows[source]
            if case .newWindow(let edit, _, _) = place {
                if let host { awaitDock(host) }
                endDrag()
                showPressWindow(shown)
                session?.editSelecting(edit)
            } else if let drop, let destination, let destinationID {
                if let host { awaitDock(host) }
                let edit = dropEdit(drop.zone, source, destinationID)
                #if KIDO_STRESS
                stressEvent("drag-completed", "\(edit)")
                #endif
                session?.dockFloat(edit, destination, shown)
                endDrag()
            } else {
                endDrag()
                showPressWindow(shown)
            }
        }
    }

    // Not from `host.rect`, which is stale for a local float after its main window moved.
    private func awaitDock(_ host: FloatWindow) {
        host.position = .awaitingDock(frame: host.frame.insetBy(dx: FloatWindow.margin, dy: FloatWindow.margin))
    }

    private func showPressWindow(_ shown: WindowID?) {
        if let shown, shown != session?.shown?.windowID { session?.springLoadWindow(shown, true) }
    }

    private final class DragChip: NSView {
        let title: String
        var theme: Chrome.Theme
        let font = NSFont.monospacedSystemFont(ofSize: 11, weight: .regular)
        init(title: String, theme: Chrome.Theme) {
            self.title = title
            self.theme = theme
            super.init(frame: .zero)
            let width = min(180, (title as NSString).size(withAttributes: [.font: font]).width + 16)
            frame.size = CGSize(width: width + 24, height: 44)
        }
        required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
        var body: CGRect { bounds.insetBy(dx: 12, dy: 12) }
        override func draw(_ dirtyRect: NSRect) {
            let rect = body
            let path = NSBezierPath(roundedRect: rect.insetBy(dx: 0.5, dy: 0.5), xRadius: 4, yRadius: 4)
            NSGraphicsContext.saveGraphicsState()
            if !theme.dark {
                let shadow = NSShadow()
                shadow.shadowColor = Chrome.paneDragShadow.color
                shadow.shadowOffset = CGSize(width: 0, height: Chrome.paneDragShadow.offset)
                shadow.shadowBlurRadius = Chrome.paneDragShadow.blur
                shadow.set()
            }
            theme.paper.setFill()
            path.fill()
            NSGraphicsContext.restoreGraphicsState()
            theme.accent.setStroke()
            path.lineWidth = 1
            path.stroke()
            let paragraph = NSMutableParagraphStyle()
            paragraph.lineBreakMode = .byTruncatingTail
            let attributes: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: theme.ink, .paragraphStyle: paragraph]
            let height = (title as NSString).size(withAttributes: attributes).height
            (title as NSString).draw(with: CGRect(x: rect.minX + 8, y: rect.midY - height / 2, width: rect.width - 16, height: height),
                options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine], attributes: attributes)
        }
    }

    private func updateChip(at point: NSPoint, source: PaneID, label: CGRect?) {
        let chip: NSWindow
        if let chipWindow { chip = chipWindow } else {
            let view = DragChip(title: session?.rowTitle(source) ?? source.description, theme: runtime.chromeTheme)
            let size = view.frame.size
            chip = GhostWindow(contentView: view)
            chip.setContentSize(size)
            chipWindow = chip
        }
        guard let view = chip.contentView as? DragChip else { return }
        let size = view.frame.size
        if view.theme != runtime.chromeTheme {
            view.theme = runtime.chromeTheme
            view.needsDisplay = true
        }
        var origin = CGPoint(x: point.x + 2, y: point.y - size.height)
        if let label, let screen = NSScreen.screens.first(where: { $0.frame.contains(point) }) ?? window?.screen {
            origin.x = min(origin.x, screen.frame.maxX - view.body.maxX)
            let body = view.body.offsetBy(dx: origin.x, dy: origin.y)
            let clearance = label.insetBy(dx: 0, dy: -4)
            if body.minY < screen.frame.minY || body.intersects(clearance) {
                let abovePointer = point.y + 4
                let aboveLabel = clearance.maxY
                let nearLabel = body.maxX > label.minX && body.minX < label.maxX
                    && abovePointer < aboveLabel && abovePointer + body.height > clearance.minY
                origin.y = (nearLabel ? aboveLabel : abovePointer) - view.body.minY
            }
        }
        chip.setFrame(CGRect(origin: origin, size: size), display: false)
        // A float can cover the chip of its own drag unless the chip is its child.
        let parent: NSWindow? = if case .pane(let id, _, .float, _) = paneDrag { floatWindows[id] } else { window }
        if let parent, parent.isVisible {
            if chip.parent !== parent { parent.addChildWindow(chip, ordered: .above) }
            if !chip.isVisible { chip.orderFront(nil) }
        }
    }

    private func paneArea(_ tiled: [Pane], _ placement: PaneLayout) -> CGRect {
        tiled.reduce(CGRect.null) { area, pane in
            area.union(placement.tiled(pane.geometry, alternate: displayed(pane.id)?.view.alternate ?? false).chrome)
        }
    }

    private func dropEdit(_ zone: DropZone, _ source: PaneID, _ windowID: WindowID) -> KoSchema.Edit {
        func edge(_ edge: Edge) -> KoSchema.Edge {
            switch edge { case .left: .left; case .right: .right; case .top: .top; case .bottom: .bottom }
        }
        return switch zone {
        case .centre(let target): .swap(KoSchema.EditSwap(other: target, pane: source))
        case .pane(let target, let side): PaneMove.beside(target, edge(side)).edit(source)
        case .window(_, let side): PaneMove.windowEdge(windowID, edge(side)).edit(source)
        }
    }

    // The drop target under `point` and its insertion bar, for a tiled pane or a float that `source` drags.
    private func dropTarget(at point: NSPoint, source: PaneID, zones: Zones) -> (zone: DropZone, rect: CGRect)? {
        guard !zoomed, session?.paneDrop(convert(point, to: nil), source, .float, nil, .probe) == .panes else { return nil }
        let tiled = shown?.visible.root.panes.filter { $0.layer == .tiled } ?? []
        let screen = screenRect(CGRect(origin: point, size: .zero)).origin
        guard session?.hostWindows.contains(where: { $0.isVisible && $0.frame.contains(screen) && $0.content.pane != source }) != true else { return nil }
        let hit = tiled.filter { $0.id != source }.lazy.compactMap { pane in
            self.displayed(pane.id).flatMap { $0.chrome.isHidden ? nil : (pane, $0.chrome.frame) }
        }.first { $0.1.contains(point) }
        guard tiled.contains(where: { $0.id != source }), let placement else { return nil }
        let area = paneArea(tiled, placement)
        let outer = CGRect(x: bounds.minX, y: area.minY, width: bounds.width, height: bounds.maxY - area.minY)
        let edge: Edge? = !outer.contains(point) ? nil
            : point.x < area.minX + 22 ? .left : point.x > area.maxX - 22 ? .right
            : point.y < area.minY + 22 ? .top : point.y > area.maxY - 22 ? .bottom : nil
        var drop: (zone: DropZone, rect: CGRect)?
        if let edge, let target = tiled.first(where: { $0.id != source }) {
            drop = (.window(target.id, edge), area)
        } else if let (pane, frame) = hit {
            let x = (point.x - frame.minX) / frame.width, y = (point.y - frame.minY) / frame.height
            let edge: Edge? = x < 0.25 ? .left : x > 0.75 ? .right : y < 0.25 ? .top : y > 0.75 ? .bottom : nil
            if zones != .own && edge == nil { return nil }
            drop = (edge.map { .pane(pane.id, $0) } ?? .centre(pane.id), frame)
        }
        guard let (zone, rect) = drop else { return nil }
        let side: Edge?, width: CGFloat, height: CGFloat
        switch zone {
        case .centre: (side, width, height) = (nil, rect.width / 2, rect.height / 2)
        case .pane(_, let edge): (side, width, height) = (edge, 4, 4)
        case .window(_, let edge): (side, width, height) = (edge, rect.width / 2, rect.height / 2)
        }
        let bar: CGRect = switch side {
        case .left: CGRect(x: rect.minX, y: rect.minY, width: width, height: rect.height)
        case .right: CGRect(x: rect.maxX - width, y: rect.minY, width: width, height: rect.height)
        case .top: CGRect(x: rect.minX, y: rect.minY, width: rect.width, height: height)
        case .bottom: CGRect(x: rect.minX, y: rect.maxY - height, width: rect.width, height: height)
        case nil: rect
        }
        return (zone, bar)
    }

    private var drag: (divider: Divider, origin: NSPoint, position: Int)?

    private func hitArea(_ divider: Divider, _ placement: PaneLayout) -> CGRect {
        let line = placement.line(divider, pixel: pixel)
        return divider.direction == .leftRight ? line.insetBy(dx: -(6 - pixel) / 2, dy: 0) : line.insetBy(dx: 0, dy: -(6 - pixel) / 2)
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        let local = convert(point, from: superview)
        guard !isHidden, bounds.contains(local) else { return nil }
        if let placement, shown?.visible.root.dividers.contains(where: { hitArea($0, placement).contains(local) }) == true { return self }
        return super.hitTest(point)
    }

    override func mouseDown(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        guard let placement else { return }
        drag = shown?.visible.root.dividers.first { hitArea($0, placement).contains(point) }
            .map { ($0, point, $0.direction == .leftRight ? $0.geometry.x : $0.geometry.y) }
        if drag != nil { displayedPanes.forEach { $0.beginResizeIntent() } }
    }

    override func mouseDragged(with event: NSEvent) {
        if paneDrag != nil { updateDrag(input(event)); return }
        guard let drag, let cell = session?.cell else { return }
        let point = convert(event.locationInWindow, from: nil)
        let position = drag.divider.direction == .leftRight
            ? drag.divider.geometry.x + Int(((point.x - drag.origin.x) / cell.width).rounded())
            : drag.divider.geometry.y + Int(((point.y - drag.origin.y) / cell.height).rounded())
        guard position != drag.position, let edit = drag.divider.resize(to: position) else { return }
        self.drag = (drag.divider, drag.origin, position)
        session?.edit(edit, .divider(drag.divider.first))
    }

    override func mouseUp(with event: NSEvent) {
        if paneDrag != nil { updateDrag(input(event)) }
        finishDividerDrag()
    }

    private func finishDividerDrag() {
        guard drag != nil else { return }
        drag = nil
        if !defersRestore { displayedPanes.forEach { $0.endResizeIntent() } }
    }

    override var acceptsFirstResponder: Bool { true }
    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53, paneDrag != nil {
            cancelDrag()
        }
        else { super.keyDown(with: event) }
    }

    override func resetCursorRects() {
        for (rect, cursor) in paneCursorRects { addCursorRect(rect, cursor: cursor) }
    }

    func floatCursorRects(_ id: PaneID) -> [(CGRect, NSCursor)] {
        guard let entry = displayed(id), let host = floatWindows[id] else { return [] }
        let chrome = entry.chrome, content = host.content
        let moved: PaneID? = if case .floating(let pane, _, _, let gesture, _)? = paneDrag { if case .resize = gesture { nil } else { pane.id } } else { nil }
        if case .dragging = host.position, moved == id { return [(chrome.frame, .closedHand)] }
        let zones = FloatContent.zones(chrome.frame)
        var result: [(CGRect, NSCursor)] = zones.flatMap { position, rect in
            rect.subtracting([content.grid]).map { ($0, .frameResize(position: position, directions: .all)) }
        }
        var cuts = zones.map(\.1)
        if entry.view.toolbarShown, let toolbar, toolbar.superview === chrome {
            result += content.convert(PaneToolbar.gripFrame, from: toolbar).subtracting(cuts).map { ($0, .openHand) }
        }
        cuts += chrome.overlays.map { content.convert($0, from: chrome) }
        if !entry.view.isHidden {
            for rect in entry.view.terminalCursorRects { for piece in content.convert(rect, from: entry.view).subtracting(cuts) { result.append((piece, entry.view.mouseCursor)) } }
        }
        return result
    }

    var paneCursorRects: [(CGRect, NSCursor)] {
        guard let placement else { return [] }
        var result: [(CGRect, NSCursor)] = []
        var covered: [CGRect] = [placement.topLine]
        func add(_ rect: CGRect, _ cursor: NSCursor) {
            result += rect.intersection(bounds).subtracting(covered).map { ($0, cursor) }
        }
        func terminal(_ id: PaneID, excluding edges: [CGRect] = []) {
            guard let entry = displayed(id), !entry.view.isHidden else { return }
            let view = entry.view
            let cuts = edges + entry.chrome.overlays.map { convert($0, from: entry.chrome) }
            for rect in view.terminalCursorRects {
                for rect in convert(rect, from: view).subtracting(cuts) { add(rect, view.mouseCursor) }
            }
        }
        let dividers = shown?.visible.root.dividers ?? []
        for d in dividers {
            add(hitArea(d, placement), d.direction == .leftRight ? .resizeLeftRight : .resizeUpDown)
        }
        covered += dividers.map { hitArea($0, placement) }
        for pane in shown?.visible.root.panes ?? [] where pane.layer == .tiled {
            terminal(pane.id)
        }
        return result
    }

    func debugResize(_ reason: @autoclosure () -> String, pane: PaneID? = nil) {
        guard debugging else { return }
        let sizes = Dictionary(uniqueKeysWithValues: (shown?.visible.root.panes ?? []).map { ($0.id, $0.geometry) })
        for view in displayedPanes where !view.isHidden && (pane == nil || pane == view.pane) {
            let cells = sizes[view.pane].map { "\($0.width)x\($0.height)" } ?? "none"
            debug("resize t=\(ProcessInfo.processInfo.systemUptime) \(reason()) pane=\(view.pane) cells=\(cells) \(view.resizeDebug)")
        }
    }

    override func viewWillStartLiveResize() {
        super.viewWillStartLiveResize()
        displayedPanes.forEach { $0.beginResizeIntent() }
    }

    override func viewDidEndLiveResize() {
        super.viewDidEndLiveResize()
        debugResize("live-end")
    }

    func sizeClient(immediately: Bool = false) {
        guard !isHidden, let placement else { return }
        session?.requestSize(cols: Int(placement.client.width), rows: Int(placement.client.height), immediately: immediately)
    }

    func sizeReport(viewport: KoSize) -> [KoWindowSize] {
        guard let windowID else { return [] }
        return [KoWindowSize(window: windowID, size: viewport)]
    }

    override func setFrameSize(_ newSize: NSSize) {
        guard frame.size != newSize else { return }
        super.setFrameSize(newSize)
        if hot {
            endDrag()
            place()
        }
        sizeClient()
    }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        if window !== newWindow { cancelDrag() }
        super.viewWillMove(toWindow: newWindow)
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if let window {
            for host in hostWindows {
                host.delegate = window.delegate
                host.appearance = window.appearance
            }
            if hot {
                needsReconcile = true
                relayout()
            }
        }
        let center = NotificationCenter.default
        for name in [NSWindow.didBecomeKeyNotification, NSWindow.didResignKeyNotification,
                     NSWindow.willCloseNotification, NSApplication.didResignActiveNotification] {
            center.removeObserver(self, name: name, object: nil)
        }
        guard let window else { return }
        center.addObserver(self, selector: #selector(didBecomeKey), name: NSWindow.didBecomeKeyNotification, object: window)
        center.addObserver(self, selector: #selector(ownerResignedKey), name: NSWindow.didResignKeyNotification, object: window)
        center.addObserver(self, selector: #selector(cancelDrag), name: NSWindow.willCloseNotification, object: window)
        center.addObserver(self, selector: #selector(cancelDrag), name: NSApplication.didResignActiveNotification, object: NSApp)
    }

    @objc private func ownerResignedKey() {
        if movingFloat == nil { cancelDrag() }
    }

    @objc private func didBecomeKey() {
        guard !isHidden, session?.updating != true, let window else { return }
        if let pane = PaneView.owner(window.firstResponder), contains(pane), !pane.isHiddenOrHasHiddenAncestor {
            session?.selectPane(pane.pane)
        } else if window.attachedSheet == nil, !(session?.sidebarFocused() ?? false), activePane?.window === window {
            focusActive(force: true)
        }
    }
}

final class GhostWindow: NSWindow {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
    init(contentView view: NSView) {
        super.init(contentRect: .zero, styleMask: .borderless, backing: .buffered, defer: false)
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        ignoresMouseEvents = true
        isReleasedWhenClosed = false
        contentView = view
    }
}
