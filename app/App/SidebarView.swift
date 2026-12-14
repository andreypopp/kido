import AppKit
import SidebarFeed
import PaneGeometry
import KoModel

extension NSPasteboard.PasteboardType {
    static let kidoReorder = Self("com.andreypopp.kido.reorder")
}

enum PaneDropPlace: Equatable {
    case panes
    case rows(WindowID)
    case refuses
}

struct PaneDragMarks: Equatable {
    enum Target: Equatable {
        case rows(WindowID)
        case panes(WindowID)
        fileprivate var window: WindowID { switch self { case .rows(let id), .panes(let id): id } }
    }
    let pane: PaneID
    let target: Target?
    let allowed: Set<WindowID>
}

final class SidebarView: NSView, NSTableViewDataSource, NSTableViewDelegate, NSMenuItemValidation {
    private struct Source: Equatable {
        let target: SessionMenuRow.Target
        let window: WindowID
    }
    private struct DragItem: Codable, Equatable {
        let owner: String
        let place: UUID
        let instance: ServerInstance
        let session: SessionID
        let window: WindowID
    }
    private final class DropScroll: NSScrollView {
        weak var list: SidebarView?
        override func draggingEntered(_ sender: any NSDraggingInfo) -> NSDragOperation { list?.dropUpdated(sender) ?? [] }
        override func draggingUpdated(_ sender: any NSDraggingInfo) -> NSDragOperation { list?.dropUpdated(sender) ?? [] }
        override func draggingExited(_ sender: (any NSDraggingInfo)?) { list?.insertionRow = nil }
        override func prepareForDragOperation(_ sender: any NSDraggingInfo) -> Bool { true }
        override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool { list?.dropPerformed(sender) ?? false }
    }
    private final class Insertion: NSView {
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
        override func draw(_ dirtyRect: NSRect) {
            Chrome.insertion.set()
            let ring = NSBezierPath(ovalIn: NSRect(x: 2.75, y: bounds.midY - 2.75, width: 5.5, height: 5.5))
            ring.lineWidth = 1.5
            ring.stroke()
            NSRect(x: 8.5, y: bounds.midY - 1, width: max(0, bounds.width - 10.5), height: 2).fill()
        }
    }
    private struct Pending {
        let selection: PendingRecordPick
        let until: TimeInterval
    }
    private struct State {
        var expanded: Set<SidebarRow.ID> = []
        var captions = SidebarCaptions()
        var pending: Pending?
        var closing: [SidebarRow.ID: TimeInterval] = [:]
    }
    private var states: [SessionMenuRow.Target: State] = [:]
    private var folded: Set<SessionMenuRow.Target> = []
    private var content = SidebarContent.current(.init(target: nil, snapshot: nil, scope: nil, projection: PaneProjection(nil)))
    private var items: [SidebarEntry] = []
    private var dragging: Source?
    private var collapsed = false
    private var heldSelection: SidebarEntry.ID?
    private let dragOwner = UUID().uuidString
    private final class PaneOutline: NSView {
        var accent = Chrome.insertion
        var filled = false
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
        override func draw(_ dirtyRect: NSRect) {
            if filled {
                NSGraphicsContext.saveGraphicsState()
                NSGraphicsContext.current?.cgContext.setAlpha(0.08)
                accent.setFill()
                bounds.fill()
                NSGraphicsContext.restoreGraphicsState()
            }
            accent.setStroke()
            let path = NSBezierPath(rect: bounds.insetBy(dx: 0.5, dy: 0.5))
            path.lineWidth = 1
            path.stroke()
        }
    }
    private let paneOutline = PaneOutline()
    var paneDrag: PaneDragMarks? {
        didSet {
            guard paneDrag != oldValue else { return }
            if paneDrag?.pane != oldValue?.pane || paneDrag?.allowed != oldValue?.allowed { table.reloadData() }
            needsLayout = true
        }
    }
    var shownWindow: () -> WindowID? = { nil }
    var zoomed: (WindowID) -> Bool = { _ in false }
    private let insertion = Insertion()
    private var insertionRow: Int? { didSet { insertion.isHidden = insertionRow == nil; needsLayout = true } }
    private var timer: Timer?
    private var tick: Timer?
    private var rendering = false
    var reorder = Reorder()
    var move: (SessionMenuRow.Target, ReorderMove) -> Void = { _, _ in }
    var activateDestination: (SessionDestination, SelectionFocus) -> Void = { _, _ in }
    var locationAction: (LocationAction) -> Void = { _ in }
    var locationMenu: (LocationCell.Content) -> NSMenu? = { _ in nil }
    var sessionAction: (SessionMenuRow.Target, SessionAction) -> Void = { _, _ in }
    var sessionMenu: (SessionMenuRow.Target) -> NSMenu? = { _ in nil }
    var closeRecord: (SessionMenuRow.Target, PaneID, String) -> Void = { _, _, _ in }
    var closePane: (SessionMenuRow.Target, SidebarRow, Bool) -> Void = { _, _, _ in }
    var releaseFocus: () -> Void = {}
    var onIntent: () -> Void = {}
    var commandTarget: () -> PaneView? = { nil }
    var leave: () -> Void = {}
    var uptime: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
    var closeTimeout: TimeInterval = 5
    var captionDelay: TimeInterval = 0.2
    var theme = Chrome.defaultTheme {
        didSet {
            guard theme != oldValue else { return }
            for index in items.indices {
                switch items[index] {
                case .pane: (table.view(atColumn: 0, row: index, makeIfNecessary: false) as? SidebarCell)?.theme = theme
                case .session: (table.view(atColumn: 0, row: index, makeIfNecessary: false) as? SessionHeaderCell)?.theme = theme
                case .location, .recent: (table.view(atColumn: 0, row: index, makeIfNecessary: false) as? LocationCell)?.theme = theme
                case .newSession: (table.view(atColumn: 0, row: index, makeIfNecessary: false) as? NewSessionCell)?.theme = theme
                }
            }
        }
    }
    var terminalDark = false { didSet { if terminalDark != oldValue { table.reloadData() } } }
    let runtimeSection: RuntimeSection
    let table = Table()
    private let scroll = DropScroll()
    var metrics: SidebarMetrics {
        didSet {
            guard metrics != oldValue else { return }
            let first = table.rows(in: table.visibleRect).location
            let offset = items.indices.contains(first) ? scroll.contentView.bounds.minY - table.rect(ofRow: first).minY : nil
            runtimeSection.metrics = metrics
            for index in items.indices {
                switch items[index] {
                case .pane: (table.view(atColumn: 0, row: index, makeIfNecessary: false) as? SidebarCell)?.metrics = metrics
                case .location, .recent: (table.view(atColumn: 0, row: index, makeIfNecessary: false) as? LocationCell)?.metrics = metrics
                case .session: (table.view(atColumn: 0, row: index, makeIfNecessary: false) as? SessionHeaderCell)?.metrics = metrics
                case .newSession: (table.view(atColumn: 0, row: index, makeIfNecessary: false) as? NewSessionCell)?.metrics = metrics
                }
            }
            resizeRows(IndexSet(items.indices))
            if let offset {
                table.tile()
                scroll.contentView.scroll(to: NSPoint(x: scroll.contentView.bounds.minX, y: table.rect(ofRow: first).minY + offset))
                scroll.reflectScrolledClipView(scroll.contentView)
            }
            needsLayout = true
        }
    }
    override var isFlipped: Bool { true }
    var position: Snapshot.Position? { content.selected.flatMap { content.snapshot(for: $0)?.client } }
    var containsFocus: Bool { Sidebar.focusView(window?.firstResponder)?.isDescendant(of: self) == true }

    init(metrics: SidebarMetrics) {
        self.metrics = metrics
        runtimeSection = RuntimeSection(metrics: metrics)
        super.init(frame: .zero)
        table.addTableColumn(NSTableColumn(identifier: .init("row")))
        table.headerView = nil
        table.style = .plain
        table.floatsGroupRows = false
        table.rowSizeStyle = .small
        table.rowHeight = metrics.paneHeight
        table.columnAutoresizingStyle = .lastColumnOnlyAutoresizingStyle
        table.tableColumns[0].resizingMask = .autoresizingMask
        table.tableColumns[0].minWidth = 0
        table.autoresizingMask = [.width]
        table.intercellSpacing = .zero
        table.backgroundColor = .clear
        table.dataSource = self
        table.delegate = self
        table.focusChanged = { [weak self] in self?.onIntent() }
        table.focusRingType = .none
        table.selectionHighlightStyle = .none
        table.setDraggingSourceOperationMask(.move, forLocal: true)
        table.setDraggingSourceOperationMask([], forLocal: false)
        insertion.isHidden = true
        table.addSubview(insertion)
        scroll.focusRingType = .none
        scroll.list = self
        scroll.registerForDraggedTypes([.kidoReorder])
        scroll.documentView = table
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.drawsBackground = false
        scroll.automaticallyAdjustsContentInsets = false
        for view in [scroll, runtimeSection] { addSubview(view) }
        runtimeSection.changed = { [weak self] in self?.needsLayout = true }
        runtimeSection.selected = { [weak self] in self?.table.deselectAll(nil) }
        runtimeSection.previous = { [weak self] in
            guard let self else { return }
            focus()
            if let last = items.indices.last(where: selectable) {
                table.selectRowIndexes([last], byExtendingSelection: false)
                table.scrollRowToVisible(last)
            }
        }
        runtimeSection.leave = { [weak self] in self?.leave() }
        wantsLayer = true
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        NotificationCenter.default.removeObserver(self, name: NSWindow.willCloseNotification, object: nil)
        if let window { NotificationCenter.default.addObserver(self, selector: #selector(windowClosed), name: NSWindow.willCloseNotification, object: window) }
        updateTick()
    }
    @objc private func windowClosed() { tick?.invalidate(); tick = nil; timer?.invalidate(); timer = nil }
    override func mouseDown(with event: NSEvent) { runtimeSection.selection = nil; super.mouseDown(with: event) }
    override func viewDidChangeEffectiveAppearance() { super.viewDidChangeEffectiveAppearance(); needsDisplay = true; table.needsDisplay = true }
    override func viewWillDraw() {
        super.viewWillDraw()
        effectiveAppearance.performAsCurrentDrawingAppearance { layer?.borderColor = Chrome.floatingListHairline.cgColor }
    }
    override func setFrameSize(_ newSize: NSSize) { super.setFrameSize(newSize); needsLayout = true }
    override func layout() {
        super.layout()
        let top = safeAreaInsets.top + (content.showsRuntimes ? 8 : 0)
        let footer = content.showsRuntimes ? runtimeSection.height : 0
        let bottom = content.showsRuntimes ? metrics.footerBottom : 0
        runtimeSection.isHidden = footer == 0
        runtimeSection.frame = CGRect(x: 0, y: max(top, bounds.height - footer - bottom), width: bounds.width, height: footer)
        runtimeSection.dark = terminalDark
        scroll.frame = CGRect(x: 0, y: top, width: bounds.width, height: max(0, bounds.height - top - bottom - footer))
        table.setFrameSize(NSSize(width: scroll.contentSize.width, height: table.frame.height))
        positionInsertion()
        paneOutline.removeFromSuperview()
        if let mark = paneDrag?.target, let target = content.selected {
            let over = mark.window
            if let rect = blockFrame(Source(target: target, window: over)) {
                paneOutline.frame = rect
                paneOutline.accent = theme.accent
                paneOutline.filled = if case .rows = mark { true } else { false }
                paneOutline.needsDisplay = true
                table.addSubview(paneOutline)
            }
        }
    }

    func paneDropPlace(at point: NSPoint, source: PaneID, arrived: WindowID? = nil) -> PaneDropPlace {
        let index = table.row(at: table.convert(point, from: nil))
        guard let (target, row) = pane(index), target == content.selected,
              content.projection(for: target).placements[source] != nil,
              (row.root != shownWindow() || arrived == row.root), !zoomed(row.root), content.availability(for: target) == .ready else { return .refuses }
        return .rows(row.root)
    }

    private func entry(_ index: Int) -> SidebarEntry? { items.indices.contains(index) ? items[index] : nil }
    private func pane(_ index: Int) -> (SessionMenuRow.Target, SidebarRow)? {
        if case .pane(let target, let row) = entry(index) { (target, row) } else { nil }
    }
    private func selectable(_ index: Int) -> Bool {
        if case .session(let header) = entry(index) {
            switch header.disclosure { case .closed, .opening: return true; case .open, .folded: return false }
        }
        guard let (_, row) = pane(index) else { return false }
        return row.clickTarget != nil || row.expandable
    }
    private func height(_ entry: SidebarEntry) -> CGFloat {
        switch entry {
        case .newSession: metrics.newSessionHeight
        case .location(let header): metrics.locationHeight(header.state)
        case .recent(let recent): metrics.recentHeight(recent.state)
        case .session(let header): metrics.sessionHeight(header)
        case .pane(_, let row): metrics.height(row)
        }
    }
    private func gap(before index: Int, in rows: [SidebarEntry]) -> CGFloat {
        if case .location = rows[index] { return metrics.locationGap }
        if case .recent = rows[index] {
            if index > 0, case .recent = rows[index - 1] { return 0 }
            return metrics.locationGap
        }
        guard index > 0 else {
            switch rows[index] { case .session, .newSession: return metrics.sessionGap; default: return 0 }
        }
        switch (rows[index - 1], rows[index]) {
        case (_, .session): return metrics.sessionGap
        case (.pane(_, let before), .pane(_, let after)): return before.root == after.root ? 0 : 6
        default: return 0
        }
    }
    private func resizeRows(_ rows: IndexSet) {
        guard !rows.isEmpty else { return }
        NSAnimationContext.runAnimationGroup { context in context.duration = 0; table.noteHeightOfRows(withIndexesChanged: rows) }
    }
    func pruneSessions(place: UUID, instance: ServerInstance, sessions: Set<SessionID>) {
        let valid: (SessionMenuRow.Target) -> Bool = { $0.place != place || $0.instance == instance && sessions.contains($0.session) }
        folded = folded.filter(valid)
        states = states.filter { valid($0.key) }
    }
    func show(_ next: SidebarContent) {
        let footerHadFocus = window?.firstResponder === runtimeSection
        let recenter = content.selected != next.selected || content.selected.flatMap { content.snapshot(for: $0)?.client } != next.selected.flatMap { next.snapshot(for: $0)?.client }
        let availabilityChanged = Set(next.targets.filter { content.availability(for: $0) != next.availability(for: $0) })
        content = next
        if !next.showsRuntimes {
            runtimeSection.selection = nil
            if footerHadFocus { window?.makeFirstResponder(table) }
        }
        render(recenter: recenter, availabilityChanged: availabilityChanged)
        needsLayout = true
    }
    private func render(recenter: Bool = false, availabilityChanged: Set<SessionMenuRow.Target> = []) {
        rendering = true
        defer { rendering = false }
        let previous = items
        let selected = entry(table.selectedRow)?.id ?? heldSelection
        let origin = scroll.contentView.bounds.origin
        let first = table.rows(in: table.visibleRect).location
        let anchor = origin.y > 0 ? entry(first).map { ($0.id, origin.y - table.rect(ofRow: first).minY) } : nil
        let targets = content.targets
        var directoryIDs: [UUID: Set<SidebarRow.ID>] = [:]
        for target in targets {
            guard let snapshot = content.snapshot(for: target) else { continue }
            let valid: Set<SidebarRow.ID>
            if target == content.selected { valid = snapshot.sidebarRowIDs }
            else if let cached = directoryIDs[target.place] { valid = cached }
            else { valid = snapshot.sidebarRowIDs; directoryIDs[target.place] = valid }
            var state = states[target] ?? State()
            state.expanded.formIntersection(valid)
            if state.pending?.selection.isLive(in: snapshot) == false { state.pending = nil }
            state.closing = state.closing.filter { valid.contains($0.key) }
            states[target] = state
        }
        items = content.entries(folded: folded, expanded: states.mapValues(\.expanded), pending: states.compactMapValues { $0.pending?.selection }) { target, rows in
            var state = states[target] ?? State()
            let rendered = state.captions.apply(rows, now: uptime(), delay: captionDelay)
            states[target] = state
            return rendered
        }
        let visible = Set(items.compactMap { entry -> SessionMenuRow.Target? in if case .pane(let target, _) = entry { target } else { nil } })
        for target in states.keys where !visible.contains(target) {
            _ = states[target]?.captions.apply([], now: uptime(), delay: captionDelay)
        }
        if collapsed, let dragging {
            items.removeAll { if case .pane(let target, let row) = $0 { target == dragging.target && row.root == dragging.window } else { false } }
        }
        let changes = items.map(\.id).difference(from: previous.map(\.id))
        table.beginUpdates()
        for change in changes {
            switch change { case .remove(let index, _, _): table.removeRows(at: [index], withAnimation: []); case .insert(let index, _, _): table.insertRows(at: [index], withAnimation: []) }
        }
        table.endUpdates()
        let old = Dictionary(uniqueKeysWithValues: previous.enumerated().map { ($0.element.id, ($0.element, gap(before: $0.offset, in: previous))) })
        let changed = IndexSet(items.indices.filter { index in
            if case .pane(let target, _) = items[index], availabilityChanged.contains(target) { return true }
            return old[items[index].id].map { $0.0 != items[index] || $0.1 != gap(before: index, in: items) } ?? false
        })
        table.reloadData(forRowIndexes: changed, columnIndexes: [0])
        resizeRows(IndexSet(items.indices.filter { index in old[items[index].id].map { height($0.0) + $0.1 } != height(items[index]) + gap(before: index, in: items) }))
        if !recenter, let selected, let index = items.firstIndex(where: { $0.id == selected }), selectable(index) {
            table.selectRowIndexes([index], byExtendingSelection: false)
        } else if let index = items.firstIndex(where: { if case .pane(_, let row) = $0 { row.focused } else { false } }) {
            table.selectRowIndexes([index], byExtendingSelection: false)
        } else { table.deselectAll(nil) }
        if recenter, let target = content.selected,
           let index = items.firstIndex(where: { if case .pane(let key, let row) = $0 { key == target && row.focused } else { false } }) ?? items.firstIndex(where: { $0.id == .session(target) }) {
            let row = table.rect(ofRow: index)
            if !table.visibleRect.isEmpty, !table.visibleRect.contains(row) { table.scrollRowToVisible(index) }
        } else {
            let y = anchor.flatMap { key, offset -> CGFloat? in
                if let index = items.firstIndex(where: { $0.id == key }) { return table.rect(ofRow: index).minY + offset }
                if case .pane(let target, _) = key, folded.contains(target), let index = items.firstIndex(where: { $0.id == .session(target) }) { return table.rect(ofRow: index).minY }
                return nil
            } ?? origin.y
            scroll.contentView.scroll(to: NSPoint(x: origin.x, y: y))
        }
        scroll.reflectScrolledClipView(scroll.contentView)
        scheduleTimer()
        updateTick()
    }
    private func scheduleTimer() {
        timer?.invalidate()
        let targets = content.targets
        let deadlines = states.map { target, state in [targets.contains(target) ? state.captions.deadline : nil, state.pending?.until] + state.closing.values.map(Optional.some) }.flatMap { $0 }.compactMap { $0 }
        guard let next = deadlines.min() else { timer = nil; return }
        timer = Timer(timeInterval: max(0, next - uptime()), repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.expireClosing()
                for key in self.states.keys {
                    if let until = self.states[key]?.pending?.until, until <= self.uptime() { self.states[key]?.pending = nil }
                }
                self.render()
            }
        }
        if let timer { RunLoop.main.add(timer, forMode: .common) }
    }
    private func now(_ target: SessionMenuRow.Target) -> Int {
        #if KIDO_VISUAL
        if let now = Self.visualNow { return now }
        #endif
        guard let clock = content.snapshot(for: target)?.clock else { return 0 }
        return clock.now + Int(clock_gettime_nsec_np(CLOCK_UPTIME_RAW)) - clock.local
    }
    private func updateTick() {
        guard window != nil, !isHidden, items.contains(where: { if case .pane(_, let row) = $0 { row.label == nil && row.started != nil } else { false } }) else { tick?.invalidate(); tick = nil; return }
        guard tick == nil else { return }
        tick = Timer(timeInterval: 1, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.ticked() } }
        if let tick { RunLoop.main.add(tick, forMode: .common) }
    }
    private func ticked() {
        guard !isHiddenOrHasHiddenAncestor else { return }
        let visible = table.rows(in: table.visibleRect)
        guard visible.location != NSNotFound else { return }
        for index in visible.location..<min(table.numberOfRows, NSMaxRange(visible)) {
            if let (target, row) = pane(index), row.label == nil && row.started != nil { (table.view(atColumn: 0, row: index, makeIfNecessary: false) as? SidebarCell)?.updateClock(now: now(target)) }
        }
    }
    func focus() {
        onIntent()
        table.keyboardSelection = true
        if table.selectedRow < 0, let index = items.firstIndex(where: { if case .pane(_, let row) = $0 { row.focused } else { false } }) { table.selectRowIndexes([index], byExtendingSelection: false) }
        window?.makeFirstResponder(table)
        if table.selectedRow >= 0 { table.scrollRowToVisible(table.selectedRow) }
    }
    private func step(_ delta: Int) {
        var index = table.selectedRow < 0 ? (delta > 0 ? -1 : items.count) : table.selectedRow
        repeat { index += delta } while items.indices.contains(index) && !selectable(index)
        if index >= items.count, content.showsRuntimes, runtimeSection.height > 0 {
            table.deselectAll(nil); runtimeSection.selection = .header; window?.makeFirstResponder(runtimeSection); return
        }
        guard items.indices.contains(index) else { return }
        table.selectRowIndexes([index], byExtendingSelection: false)
        table.scrollRowToVisible(index)
    }
    fileprivate func activate(_ index: Int, focus: SelectionFocus) {
        if case .session(let header) = entry(index) {
            if case .closed = header.disclosure, header.availability == .ready { sessionAction(header.target, .open) }
            return
        }
        guard let (target, row) = pane(index), let position = row.clickTarget else { return }
        let pick = row.rootPick ?? row.pick
        if let pick {
            states[target, default: State()].pending = Pending(selection: PendingRecordPick(pick: pick, snapshot: content.snapshot(for: target)), until: uptime() + 1)
        }
        activateDestination(.init(target: target, selection: .pane(position, record: pick?.record)), focus)
        render()
    }
    func recordSelectionFailed(_ target: SessionMenuRow.Target, _ pane: PaneID, _ record: String) {
        guard let pending = states[target]?.pending, pending.selection.pick.pane.pane == pane, pending.selection.pick.record == record else { return }
        states[target]?.pending = nil
        render()
    }
    func isClosing(_ target: SessionMenuRow.Target, _ id: SidebarRow.ID) -> Bool { states[target]?.closing[id] != nil }
    func beginClosing(_ target: SessionMenuRow.Target, _ row: SidebarRow) {
        guard let pick = row.closing, !isClosing(target, row.id), content.availability(for: target) == .ready else { return }
        states[target, default: State()].closing[row.id] = uptime() + closeTimeout
        closeRecord(target, pick.pane.pane, pick.record)
        reload(.pane(target, row.id))
        scheduleTimer()
    }
    private func reload(_ id: SidebarEntry.ID) {
        if let index = items.firstIndex(where: { $0.id == id }) { table.reloadData(forRowIndexes: [index], columnIndexes: [0]) }
    }
    func expireClosing() {
        for target in states.keys {
            let expired = states[target]?.closing.filter { $0.value <= uptime() }.keys.map { $0 } ?? []
            for id in expired { states[target]?.closing[id] = nil; reload(.pane(target, id)) }
        }
        scheduleTimer()
    }
    private func closeSelectedRecord() -> Bool {
        guard let (target, row) = pane(table.selectedRow), case .program = row.kind else { return false }
        beginClosing(target, row)
        return true
    }
    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        guard CommandScope(item).isAvailable else { return false }
        switch item.action {
        case #selector(showRecord(_:)): return recordRow(item)?.1.pick != nil
        case #selector(closeRecordItem(_:)): return recordRow(item).map { $0.1.closing != nil && !isClosing($0.0, $0.1.id) && content.availability(for: $0.0) == .ready } ?? false
        case #selector(runCommand(_:)): return (window?.firstResponder === table || window?.firstResponder === runtimeSection) && commandTarget()?.validateMenuItem(item) == true
        default: return false
        }
    }
    private func recordRow(_ item: NSMenuItem) -> (SessionMenuRow.Target, SidebarRow)? {
        guard let id = item.representedObject as? SidebarEntry.ID, let index = items.firstIndex(where: { $0.id == id }) else { return nil }
        return pane(index)
    }
    @objc func runCommand(_ sender: NSMenuItem) {
        guard window?.firstResponder === table || window?.firstResponder === runtimeSection, let pane = commandTarget() else { return }
        if case .close? = sender.representedObject as? PaneCommand, window?.firstResponder === table, closeSelectedRecord() { return }
        leave(); pane.runCommand(sender)
    }
    fileprivate func menu(forRowAt index: Int) -> NSMenu? {
        switch entry(index) {
        case .location(let header): return locationMenu(.connected(header))
        case .recent(let recent): return locationMenu(.recent(recent))
        case .session(let header): return sessionMenu(header.target)
        case .pane(_, let row):
            guard case .program = row.kind, row.pick != nil || row.closing != nil else { return nil }
            let menu = NSMenu()
            if row.pick != nil { let item = menu.addItem(withTitle: "Show", action: #selector(showRecord(_:)), keyEquivalent: ""); item.target = self; item.representedObject = items[index].id }
            if row.closing != nil { let item = menu.addItem(withTitle: "Close", action: #selector(closeRecordItem(_:)), keyEquivalent: ""); item.target = self; item.representedObject = items[index].id }
            return menu
        case .newSession, nil: return nil
        }
    }
    @objc private func showRecord(_ item: NSMenuItem) { if let id = item.representedObject as? SidebarEntry.ID, let index = items.firstIndex(where: { $0.id == id }) { activate(index, focus: .pane) } }
    @objc private func closeRecordItem(_ item: NSMenuItem) { if let (target, row) = recordRow(item) { beginClosing(target, row) } }
    func select(_ position: Snapshot.Position) {
        guard let target = content.selected else { return }
        let rows = items.compactMap { if case .pane(let key, let row) = $0, key == target { row } else { nil } }
        guard let row = visibleSidebarRow(for: position.pane, in: rows, projection: content.projection(for: target)), let index = items.firstIndex(where: { $0.id == .pane(target, rows[row].id) }) else { return }
        table.selectRowIndexes([index], byExtendingSelection: false); table.scrollRowToVisible(index)
    }
    func refresh() { render() }
    func resetCaptions() { for target in states.keys { states[target]?.captions = SidebarCaptions() } }
    func setExpanded(_ target: SessionMenuRow.Target, _ id: SidebarRow.ID, _ expanded: Bool) {
        if expanded { states[target, default: State()].expanded.insert(id) } else { states[target]?.expanded.remove(id) }
        render()
    }
    func toggleSession(_ target: SessionMenuRow.Target) {
        if let header = items.compactMap({ entry -> SessionHeader? in if case .session(let header) = entry, header.target == target { header } else { nil } }).first {
            switch header.disclosure {
            case .closed: if header.availability == .ready { sessionAction(target, .open) }; return
            case .opening: return
            case .open, .folded: break
            }
        }
        if folded.contains(target) { folded.remove(target) } else { folded.insert(target) }
        render()
    }
    fileprivate func key(_ event: NSEvent) -> Bool {
        if [123, 124].contains(event.keyCode), case .session(let header) = entry(table.selectedRow) {
            switch header.disclosure { case .closed, .opening: return true; case .open, .folded: break }
        }
        if event.modifierFlags.intersection([.command, .control, .option, .shift]).isEmpty,
           [123, 124].contains(event.keyCode), let (target, row) = pane(table.selectedRow), row.expandable { setExpanded(target, row.id, event.keyCode == 124); return true }
        let mods = event.modifierFlags.intersection([.command, .control, .option])
        switch (Int(event.keyCode), event.charactersIgnoringModifiers ?? "", mods) {
        case (125, _, []), (_, "j", []), (_, "n", .control): step(1)
        case (126, _, []), (_, "k", []), (_, "p", .control): step(-1)
        case (36, _, []), (76, _, []): activate(table.selectedRow, focus: .pane)
        case (51, _, []), (117, _, []): return closeSelectedRecord()
        case (53, _, []): releaseFocus()
        default: return false
        }
        return true
    }
    func tableViewSelectionDidChange(_ notification: Notification) { if !rendering { runtimeSection.selection = nil; onIntent() } }
    private func source(_ index: Int) -> Source? {
        guard let (target, row) = pane(index), row.topLevel != nil, content.availability(for: target) == .ready else { return nil }
        return Source(target: target, window: row.root)
    }
    private func dragItem(_ source: Source) -> DragItem { .init(owner: dragOwner, place: source.target.place, instance: source.target.instance, session: source.target.session, window: source.window) }
    private func blockRows(_ source: Source) -> Range<Int>? {
        let indices = items.indices.filter { if case .pane(let target, let row) = items[$0] { target == source.target && row.root == source.window } else { false } }
        guard let first = indices.first, let last = indices.last else { return nil }
        return first..<(last + 1)
    }
    private struct DropTarget { let row: Int; let move: ReorderMove? }
    private func dropTarget(_ info: any NSDraggingInfo) -> DropTarget? {
        guard let dragging, !items.isEmpty, let data = info.draggingPasteboard.data(forType: .kidoReorder),
              let item = try? JSONDecoder().decode(DragItem.self, from: data), item == dragItem(dragging) else { return nil }
        let y = table.convert(info.draggingLocation, from: nil).y
        let hit = table.row(at: NSPoint(x: table.bounds.midX, y: y))
        let index = hit >= 0 ? hit : y < table.rect(ofRow: 0).minY ? 0 : items.count - 1
        guard let (target, row) = pane(index), target == dragging.target,
              let block = blockRows(.init(target: target, window: row.root)) else { return nil }
        var roots: [WindowID] = []
        for item in items { if case .pane(let key, let row) = item, key == target, roots.last != row.root { roots.append(row.root) } }
        guard let at = roots.firstIndex(of: row.root) else { return nil }
        let above = y < (table.rect(ofRow: block.lowerBound).minY + gap(before: block.lowerBound, in: items) + table.rect(ofRow: block.upperBound - 1).maxY) / 2
        let slot = above ? at : at + 1
        let all = content.snapshot(for: target)?.sessions.first { $0.id == target.session }?.nodes.map(\.window) ?? roots
        let destination = slot < roots.count ? all.firstIndex(of: roots[slot]) ?? all.count : all.count
        return .init(row: above ? block.lowerBound : block.upperBound, move: ReorderMove.placing(dragging.window, at: destination, in: all).map { .window(target.session, dragging.window, relativeTo: $0.anchor, $0.placement) })
    }
    func tableView(_ tableView: NSTableView, pasteboardWriterForRow row: Int) -> (any NSPasteboardWriting)? {
        guard reorder.gesture == nil, reorder.state.pending == nil, let source = source(row), let data = try? JSONEncoder().encode(dragItem(source)) else { return nil }
        let item = NSPasteboardItem(); item.setData(data, forType: .kidoReorder); return item
    }
    func tableView(_ tableView: NSTableView, draggingSession session: NSDraggingSession, willBeginAt screenPoint: NSPoint, forRowIndexes rowIndexes: IndexSet) {
        guard let index = rowIndexes.first, let source = source(index), reorder.claim(.sidebar) else { return }
        dragging = source; heldSelection = entry(table.selectedRow)?.id
    }
    private func blockFrame(_ source: Source) -> CGRect? {
        guard let rows = blockRows(source) else { return nil }
        var frame = table.rect(ofRow: rows.lowerBound).union(table.rect(ofRow: rows.upperBound - 1))
        let gap = gap(before: rows.lowerBound, in: items)
        frame.origin.y += gap
        frame.size.height -= gap
        return frame
    }

    fileprivate func dragImage(_ items: [NSDraggingItem]) {
        for item in items {
            let row = table.row(at: NSPoint(x: item.draggingFrame.midX, y: item.draggingFrame.midY))
            guard let source = source(row), let frame = blockFrame(source) else { continue }
            guard let bitmap = table.bitmapImageRepForCachingDisplay(in: frame) else { continue }
            table.cacheDisplay(in: frame, to: bitmap)
            let image = NSImage(size: frame.size); image.addRepresentation(bitmap); item.setDraggingFrame(frame, contents: image)
        }
    }
    func tableView(_ tableView: NSTableView, draggingSession session: NSDraggingSession, endedAt screenPoint: NSPoint, operation: NSDragOperation) {
        insertionRow = nil; dragging = nil; reorder.release(.sidebar); collapsed = false; render(); heldSelection = nil
    }
    private func dropUpdated(_ info: any NSDraggingInfo) -> NSDragOperation {
        if !collapsed, dragging != nil { collapsed = true; render() }
        let clip = scroll.contentView, point = clip.convert(info.draggingLocation, from: nil)
        let step: CGFloat = point.y < clip.bounds.minY + 24 ? -8 : point.y > clip.bounds.maxY - 24 ? 8 : 0
        let y = min(max(clip.bounds.minY + step, -scroll.contentInsets.top), max(-scroll.contentInsets.top, table.frame.height - clip.bounds.height))
        if dragging != nil, y != clip.bounds.minY { clip.scroll(to: NSPoint(x: clip.bounds.minX, y: y)); scroll.reflectScrolledClipView(clip) }
        guard let target = dropTarget(info) else { insertionRow = nil; if dragging != nil { NSCursor.operationNotAllowed.set() }; return [] }
        insertionRow = target.row; table.addSubview(insertion, positioned: .above, relativeTo: nil); positionInsertion(); return .move
    }
    private func positionInsertion() {
        guard let row = insertionRow, !items.isEmpty else { return }
        let line = row < items.count ? table.rect(ofRow: row).minY : table.rect(ofRow: items.count - 1).maxY
        insertion.frame = NSRect(x: 0, y: line - 4, width: table.bounds.width, height: 8)
    }
    private func dropPerformed(_ info: any NSDraggingInfo) -> Bool {
        insertionRow = nil
        guard let target = dragging?.target, let move = dropTarget(info)?.move else { return false }
        self.move(target, move); return true
    }
    fileprivate func contentRow(at point: NSPoint) -> Int {
        let row = table.row(at: point)
        guard row >= 0, point.y >= table.rect(ofRow: row).minY + gap(before: row, in: items) else { return -1 }
        if hasSeparator(at: row), point.y < table.rect(ofRow: row).minY + gap(before: row, in: items) + metrics.locationLine { return -1 }
        return row
    }
    private func hasSeparator(at index: Int) -> Bool {
        switch items[index] {
        case .location: true
        case .recent: index == 0 || { if case .recent = items[index - 1] { false } else { true } }()
        default: false
        }
    }
    func numberOfRows(in tableView: NSTableView) -> Int { items.count }
    func tableView(_ tableView: NSTableView, heightOfRow row: Int) -> CGFloat { height(items[row]) + gap(before: row, in: items) }
    func tableView(_ tableView: NSTableView, shouldSelectRow row: Int) -> Bool { selectable(row) }
    func tableView(_ tableView: NSTableView, rowViewForRow row: Int) -> NSTableRowView? {
        let id = NSUserInterfaceItemIdentifier("row")
        let view = tableView.makeView(withIdentifier: id, owner: nil) as? SidebarSelectionRow ?? SidebarSelectionRow()
        view.identifier = id; return view
    }
    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row index: Int) -> NSView? {
        switch items[index] {
        case .newSession(let connection):
            let cell = tableView.makeView(withIdentifier: NewSessionCell.id, owner: nil) as? NewSessionCell ?? NewSessionCell(metrics)
            cell.metrics = metrics; cell.theme = theme; cell.gap = gap(before: index, in: items)
            cell.action = { [weak self] in self?.locationAction(.create(connection)) }
            cell.alphaValue = paneDrag == nil ? 1 : theme.outageAlpha
            return cell
        case .location, .recent:
            let cell = tableView.makeView(withIdentifier: LocationCell.id, owner: nil) as? LocationCell ?? LocationCell(metrics)
            cell.metrics = metrics
            cell.theme = theme
            cell.gap = gap(before: index, in: items)
            cell.hasSeparator = hasSeparator(at: index)
            switch items[index] {
            case .location(let header): cell.configure(.connected(header))
            case .recent(let recent): cell.configure(.recent(recent))
            default: break
            }
            cell.action = { [weak self] in self?.locationAction($0) }
            cell.contextMenu = { [weak self] in self?.locationMenu($0) }
            cell.alphaValue = paneDrag == nil ? 1 : theme.outageAlpha
            return cell
        case .session(let header):
            let cell = tableView.makeView(withIdentifier: SessionHeaderCell.id, owner: nil) as? SessionHeaderCell ?? SessionHeaderCell(metrics)
            cell.metrics = metrics; cell.gap = gap(before: index, in: items); cell.theme = theme; cell.configure(header)
            cell.refusesPaneDrag = paneDrag != nil && header.target != content.selected
            cell.fold = { [weak self] in self?.toggleSession($0) }
            cell.contextMenu = { [weak self] target in self?.sessionMenu(target) }
            cell.action = { [weak self] target, action in self?.sessionAction(target, action) }
            return cell
        case .pane(let target, let row):
            let cell = tableView.makeView(withIdentifier: SidebarCell.id, owner: nil) as? SidebarCell ?? SidebarCell(metrics)
            cell.metrics = metrics; cell.gap = gap(before: index, in: items); cell.terminalDark = terminalDark
            cell.theme = theme
            cell.appearanceState = content.availability(for: target) == .ready ? .ready : .outage
            cell.configure(row, now: now(target), closing: isClosing(target, row.id))
            cell.refusesPaneDrag = paneDrag.map { marks in
                let source: Bool = if case .pane(_, let pane) = row.id { pane == marks.pane } else { false }
                return target != content.selected || !marks.allowed.contains(row.root) || source
            } ?? false
            cell.press = { [weak self] in if let index = self?.items.firstIndex(where: { $0.id == .pane(target, row.id) }) { self?.activate(index, focus: .pane) } }
            cell.disclosure.invoke = { [weak self] in if case .branch(let expanded, _) = row.disclosure { self?.setExpanded(target, row.id, !expanded) } }
            cell.close.invoke = { [weak self] in if row.target != nil { self?.closePane(target, row, NSApp.currentEvent?.modifierFlags.contains(.option) == true) } else { self?.beginClosing(target, row) } }
            return cell
        }
    }
    #if KIDO_STRESS
    var stressRows: [SidebarRow] { items.compactMap { if case .pane(_, let row) = $0 { row } else { nil } } }
    #endif
    #if KIDO_VISUAL
    static var visualNow: Int?
    var visualContent: SidebarContent { content }
    var visualEntries: [SidebarEntry] { items }
    var visualTarget: SessionMenuRow.Target? { content.selected }
    func visualExpand(_ ids: Set<SidebarRow.ID>) { if let target = content.selected { states[target, default: State()].expanded.formUnion(ids); render() } }
    var visualTable: NSTableView { table }
    var visualScroll: NSScrollView { scroll }
    var visualCaptionDeadline: TimeInterval? { states.values.compactMap { $0.captions.deadline }.min() }
    var visualRows: [SidebarRow] { items.compactMap { if case .pane(_, let row) = $0 { row } else { nil } } }
    func visualJump(_ row: SidebarRow) { if let target = content.selected, let index = items.firstIndex(where: { $0.id == .pane(target, row.id) }) { activate(index, focus: .pane) } }
    var visualDragging: String? { dragging.map { "\($0)" } }
    var visualInsertion: NSRect? { insertion.isHidden ? nil : insertion.frame }
    override func draw(_ dirtyRect: NSRect) {
        (layer?.backgroundColor.flatMap { NSColor(cgColor: $0) } ?? Chrome.defaultPaper).setFill() // chrome-allow: visual-only layer colour conversion
        bounds.fill()
    }
    #endif
}

final class Table: NSTableView {
    #if KIDO_VISUAL
    private(set) var visualReloadCount = 0
    override func reloadData() {
        visualReloadCount += 1
        super.reloadData()
    }
    #endif
    var focusChanged: () -> Void = {}
    override func becomeFirstResponder() -> Bool {
        let accepted = super.becomeFirstResponder()
        if accepted { redrawCells(); focusChanged() }
        return accepted
    }
    override func resignFirstResponder() -> Bool {
        let accepted = super.resignFirstResponder()
        if accepted { redrawCells(); focusChanged() }
        return accepted
    }
    var keyboardSelection = false {
        didSet { redrawCells() }
    }
    private func redrawCells() {
        enumerateAvailableRowViews { row, _ in row.subviews.forEach { $0.needsLayout = true; $0.needsDisplay = true } }
    }
    override var acceptsFirstResponder: Bool { Sidebar.allowsFirstResponder(self, in: window) && super.acceptsFirstResponder }
    override func mouseDown(with event: NSEvent) {
        guard let sidebar = delegate as? SidebarView, sidebar.contentRow(at: convert(event.locationInWindow, from: nil)) >= 0 else { return }
        let row = sidebar.contentRow(at: convert(event.locationInWindow, from: nil))
        if let cell = view(atColumn: 0, row: row, makeIfNecessary: true) as? NewSessionCell { cell.press(); return }
        if let location = view(atColumn: 0, row: row, makeIfNecessary: true) as? LocationCell { location.handleMouseDown(event); return }
        if let header = view(atColumn: 0, row: row, makeIfNecessary: true) as? SessionHeaderCell { header.handleMouseDown(event); return }
        if let cell = view(atColumn: 0, row: row, makeIfNecessary: true) as? SidebarCell,
           cell.disclosureContains(convert(event.locationInWindow, from: nil), from: self) {
            cell.disclosure.invoke()
            return
        }
        keyboardSelection = false
        super.mouseDown(with: event)
        guard let up = NSApp.currentEvent, up.type == .leftMouseUp,
              hypot(up.locationInWindow.x - event.locationInWindow.x, up.locationInWindow.y - event.locationInWindow.y) < 4 else { return }
        sidebar.activate(sidebar.contentRow(at: convert(event.locationInWindow, from: nil)), focus: sidebar.containsFocus ? .sidebar : .pane)
    }
    override func beginDraggingSession(with items: [NSDraggingItem], event: NSEvent, source: any NSDraggingSource) -> NSDraggingSession {
        (delegate as? SidebarView)?.dragImage(items)
        #if KIDO_VISUAL
        let session = NSDraggingSession.perform(NSSelectorFromString("new")).takeRetainedValue() as! NSDraggingSession
        visualDrag = (items, session, source)
        return session
        #else
        return super.beginDraggingSession(with: items, event: event, source: source)
        #endif
    }
    #if KIDO_VISUAL
    private(set) var visualDrag: (items: [NSDraggingItem], session: NSDraggingSession, source: any NSDraggingSource)?
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    #endif
    override func frameOfCell(atColumn column: Int, row: Int) -> NSRect {
        rect(ofRow: row)
    }
    override func menu(for event: NSEvent) -> NSMenu? {
        (delegate as? SidebarView).flatMap { $0.menu(forRowAt: $0.contentRow(at: convert(event.locationInWindow, from: nil))) } ?? super.menu(for: event)
    }
    override func keyDown(with event: NSEvent) {
        keyboardSelection = true
        if (delegate as? SidebarView)?.key(event) != true { super.keyDown(with: event) }
    }
}
