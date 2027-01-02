import AppKit
import CoreText
import SidebarFeed
import PaneGeometry
import KoModel

final class WindowTabs: NSView {
    private final class HeaderBackground: NSView {
        var theme = Chrome.defaultTheme
        var active: NSRect?
        var dragged: NSRect?
        var cells = NSRect.zero
        override var isOpaque: Bool { true }
        override func draw(_ rect: NSRect) {
            effectiveAppearance.performAsCurrentDrawingAppearance {
                theme.paper.setFill(); bounds.fill()
                theme.line.setFill()
                NSRect(x: 0, y: 0, width: bounds.width, height: 1).fill()
                NSGraphicsContext.saveGraphicsState()
                defer { NSGraphicsContext.restoreGraphicsState() }
                cells.clip()
                if let active {
                    theme.band.setFill(); active.fill()
                    theme.accent.setFill()
                    NSRect(x: active.minX, y: 0, width: active.width, height: 2).fill()
                }
                if let dragged {
                    NSGraphicsContext.saveGraphicsState()
                    if !theme.dark {
                        let shadow = NSShadow()
                        shadow.shadowColor = Chrome.tabDragShadow.color
                        shadow.shadowOffset = NSSize(width: 0, height: Chrome.tabDragShadow.offset)
                        shadow.shadowBlurRadius = Chrome.tabDragShadow.blur
                        shadow.set()
                    }
                    theme.paper.setFill(); dragged.fill()
                    NSGraphicsContext.restoreGraphicsState()
                    theme.strong.setStroke()
                    NSBezierPath(rect: dragged.insetBy(dx: 0.5, dy: 0.5)).stroke()
                }
            }
        }
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }
    private let headerBackground = HeaderBackground()
    weak var sidebar: Sidebar?
    func refreshHeader() { refreshHeader(geometry(dragPoint)) }

    private func refreshHeader(_ geometry: Geometry) {
        guard let window = headerBackground.window, let content = headerBackground.superview else { return }
        let left = sidebar?.headerDivider(in: window) ?? 0
        let main = window === sidebar?.view.window
        headerBackground.isHidden = sidebar?.hasPaneHeader == false
        let height = main ? window.frame.height - window.contentLayoutRect.maxY : content.bounds.height
        let frame = NSRect(x: left, y: content.bounds.maxY - height, width: max(0, content.bounds.maxX - left), height: height)
        let moved = headerBackground.frame != frame
        if moved {
            headerBackground.frame = frame
            content.needsDisplay = true
        }
        let strip = window === self.window ? convert(geometry.strip, to: headerBackground) : .zero
        let cells = NSRect(x: strip.minX, y: 0, width: strip.width, height: frame.height)
        let active = self.window === window && !isHiddenOrHasHiddenAncestor ? entries.firstIndex(where: \.active).map {
            let cell = convert(NSRect(x: presented($0, geometry), y: 0, width: geometry.width, height: bounds.height), to: headerBackground)
            return NSRect(x: cell.minX, y: 0, width: cell.width, height: frame.height)
        } : nil
        let dragged = geometry.drop.map {
            let cell = convert(NSRect(x: $0.x, y: 0, width: geometry.width, height: bounds.height), to: headerBackground)
            return NSRect(x: cell.minX, y: 0, width: cell.width, height: frame.height)
        }
        if moved || headerBackground.cells != cells || headerBackground.active != active || headerBackground.dragged != dragged {
            headerBackground.cells = cells
            headerBackground.active = active
            headerBackground.dragged = dragged
            headerBackground.needsDisplay = true
        }
    }

    let addWindow = SidebarTextButton()
    let closeButton = SidebarTextButton()
    var close: (SessionModel.Tab, Bool) -> Void = { _, _ in }
    private var hovered: Int?
    private var hoveredTab: Int?
    override init(frame: NSRect) {
        super.init(frame: frame)
        addWindow.title = "+"
        addWindow.verticalAlignment = .inkCenter
        addWindow.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
        addWindow.toolTip = "New window"
        addWindow.setAccessibilityLabel("New window")
        closeButton.title = "×"
        closeButton.verticalAlignment = .inkCenter
        closeButton.font = .systemFont(ofSize: 12)
        closeButton.ink = .ink
        closeButton.toolTip = "Close window"
        closeButton.setAccessibilityLabel("Close window")
        addSubview(addWindow)
        addSubview(closeButton)
        closeButton.isHidden = true
        closeButton.invoke = { [weak self] in
            guard let self, let hovered, entries.indices.contains(hovered) else { return }
            close(entries[hovered], NSApp.currentEvent?.modifierFlags.contains(.option) == true)
        }
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .mouseMoved, .activeAlways, .inVisibleRect], owner: self))
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
    override func mouseEntered(with event: NSEvent) { mouseMoved(with: event) }
    override func mouseExited(with event: NSEvent) { hovered = nil; hoveredTab = nil; needsLayout = true; needsDisplay = true }
    override func mouseMoved(with event: NSEvent) {
        guard dragPoint == nil else { return }
        let point = convert(event.locationInWindow, from: nil)
        let geometry = geometry(nil)
        let index = Int((point.x + offset) / geometry.width)
        let slot = NSRect(x: origin(index, geometry) + geometry.width - 22, y: bounds.midY - 8, width: 16, height: 16)
        hoveredTab = geometry.strip.contains(point) && entries.indices.contains(index) ? index : nil
        hovered = slot.minX >= 0 && slot.maxX <= bounds.width - 28 && slot.contains(point) && entries.indices.contains(index) ? index : nil
        needsLayout = true; needsDisplay = true
    }
    var entries: [SessionModel.Tab] = [] {
        didSet {
            if let press, !entries.contains(where: { $0.id == press.id }) { endDrag(commit: false) }
            needsLayout = true; needsDisplay = true
        }
    }
    var reorder = Reorder()
    struct Scope: Equatable {
        let session: SessionID
        let generation: Int
        let instance: ServerInstance?
    }
    var scope: Scope? {
        didSet { if scope != oldValue, press != nil { endDrag(commit: false) } }
    }
    var move: (ReorderMove) -> Void = { _ in }
    private var press: (id: WindowID, origin: NSPoint, grab: CGFloat, session: SessionID?)?
    private var dragPoint: NSPoint?
    private var escape: Any?
    private var autoscroll: Timer?
    private var settling: [WindowID: CGFloat] = [:]
    private var animating = false
    @objc dynamic private var progress: CGFloat = 1 { didSet { refreshHeader(); needsDisplay = true } }
    #if KIDO_VISUAL
    var visualHeader: NSView { headerBackground }
    var visualActiveBand: NSRect? { headerBackground.active }
    static var visualReduceMotion: Bool?
    var visualAnimating: Bool { progress < 1 }
    func visualFinishAnimation() { progress = 1 }
    func visualPresentedLabelRect(_ index: Int) -> NSRect {
        let geometry = geometry(dragPoint)
        return label(presented(index, geometry), geometry)
    }
    #endif

    override class func defaultAnimation(forKey key: NSAnimatablePropertyKey) -> Any? {
        key == "progress" ? CABasicAnimation() : super.defaultAnimation(forKey: key)
    }

    private func presented(_ index: Int, _ geometry: Geometry) -> CGFloat {
        let target = origin(index, geometry)
        guard progress < 1, index != geometry.drop?.from, let start = settling[entries[index].id] else { return target }
        return start - offset + (target - start + offset) * progress
    }

    private func positions(_ geometry: Geometry) -> [WindowID: CGFloat] {
        Dictionary(entries.indices.map { (entries[$0].id, presented($0, geometry) + offset) }) { first, _ in first }
    }

    private func slide(from start: [WindowID: CGFloat]) {
        var reduce = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        #if KIDO_VISUAL
        reduce = Self.visualReduceMotion ?? reduce
        #endif
        guard !reduce, Set(start.keys) == Set(entries.map(\.id)), positions(geometry(dragPoint)) != start else { return }
        settling = start
        progress = 0
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.18
            context.timingFunction = CAMediaTimingFunction(name: .easeOut)
            animator().progress = 1
        }
    }

    func animated(_ change: () -> Void) {
        guard !animating else { return change() }
        animating = true
        defer { animating = false }
        let start = positions(geometry(dragPoint))
        change()
        slide(from: start)
    }
    var select: (WindowStep) -> Void = { _ in }
    var theme: (background: Chrome.Theme, appearance: NSAppearance?) = (Chrome.defaultTheme, nil) {
        didSet {
            headerBackground.theme = theme.background
            headerBackground.needsDisplay = true
            addWindow.theme = theme.background
            closeButton.theme = theme.background
            synchronizeHost()
            needsDisplay = true
        }
    }
    private var offset: CGFloat = 0

    private func synchronizeHost() {
        guard let window = window ?? sidebar?.view.window,
              let content = window === sidebar?.view.window ? window.contentView?.superview : window.contentView else {
            headerBackground.removeFromSuperview(); return
        }
        window.appearance = theme.appearance
        if headerBackground.superview !== content {
            headerBackground.autoresizingMask = [.width, .minYMargin]
            headerBackground.frame = content.bounds
            content.addSubview(headerBackground, positioned: window === sidebar?.view.window ? .above : .below, relativeTo: window === sidebar?.view.window ? window.contentView : nil)
        }
        refreshHeader()
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        endDrag(commit: false)
        synchronizeHost()
    }
    override func layout() {
        super.layout()
        let geometry = geometry(dragPoint)
        refreshHeader(geometry)
        addWindow.frame = NSRect(x: bounds.width - 28, y: 0, width: 28, height: bounds.height)
        closeButton.isHidden = dragPoint != nil || hovered == nil || !entries.indices.contains(hovered ?? -1)
        if let hovered, !closeButton.isHidden {
            closeButton.frame = NSRect(x: origin(hovered, geometry) + geometry.width - 22, y: bounds.midY - 8, width: 16, height: 16)
            closeButton.isHidden = closeButton.frame.minX < 0 || closeButton.frame.maxX > bounds.width - 28
            closeButton.setAccessibilityLabel("Close window: " + entries[hovered].name)
        }
    }
    override var mouseDownCanMoveWindow: Bool { false }

    private func tabWidth(_ count: Int) -> CGFloat { max(85, min(220, max(0, bounds.width - 28) / CGFloat(max(1, count)))) }

    override func hitTest(_ point: NSPoint) -> NSView? {
        let local = convert(point, from: superview)
        let tabWidth = tabWidth(entries.count)
        guard !isHidden, bounds.contains(local) else { return nil }
        if local.x >= bounds.width - 28 { return addWindow }
        if !closeButton.isHidden, closeButton.frame.contains(local) { return closeButton }
        guard local.x + offset < tabWidth * CGFloat(entries.count) else { return nil }
        return self
    }

    private struct Geometry {
        let width: CGFloat, number: CGFloat, strip: NSRect, limit: CGFloat
        var drop: (from: Int, to: Int, x: CGFloat)?
    }

    private func geometry(_ point: NSPoint?) -> Geometry {
        let width = tabWidth(entries.count)
        let strip = NSRect(x: 0, y: 0, width: max(0, bounds.width - 28), height: bounds.height)
        let number = width >= 110 ? ceil(("\(entries.count)" as NSString).size(withAttributes: [.font: NSFont.monospacedSystemFont(ofSize: 10, weight: .regular)]).width) + 6 : 0
        var geometry = Geometry(width: width, number: number, strip: strip, limit: max(0, width * CGFloat(entries.count) - strip.width))
        if let press, let point, let from = entries.firstIndex(where: { $0.id == press.id }) {
            let x = max(geometry.strip.minX, min(geometry.strip.maxX - width, point.x - press.grab))
            let to = geometry.strip.contains(point) ? max(0, min(entries.count - 1, Int(((point.x - press.grab + offset) / width).rounded()))) : from
            geometry.drop = (from, to, x)
        }
        return geometry
    }

    private func origin(_ index: Int, _ geometry: Geometry) -> CGFloat {
        guard let (from, to, x) = geometry.drop else { return CGFloat(index) * geometry.width - offset }
        if index == from { return x }
        let rest = index > from ? index - 1 : index
        return CGFloat(rest >= to ? rest + 1 : rest) * geometry.width - offset
    }

    override func mouseDown(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        let geometry = geometry(nil)
        guard geometry.strip.contains(point) else { return }
        let index = Int((point.x + offset) / geometry.width)
        guard entries.indices.contains(index) else { return }
        press = (entries[index].id, point, point.x - origin(index, geometry), scope?.session)
    }

    override func mouseDragged(with event: NSEvent) {
        guard let press else { return }
        let point = convert(event.locationInWindow, from: nil)
        if dragPoint == nil {
            guard hypot(point.x - press.origin.x, point.y - press.origin.y) >= 4, reorder.claim(.tab) else { return }
            hovered = nil
            hoveredTab = nil
            escape = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
                guard event.keyCode == 53, let self, dragPoint != nil else { return event }
                endDrag(commit: false)
                return nil
            }
        }
        let current = geometry(dragPoint ?? press.origin), next = geometry(point)
        let start = current.drop?.to != next.drop?.to ? positions(current) : nil
        dragPoint = point
        if let start { slide(from: start) }
        if autoscroll == nil, edgeStep(next) != 0 {
            let timer = Timer(timeInterval: 1.0 / 60, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.scrollEdge() } }
            RunLoop.main.add(timer, forMode: .common)
            autoscroll = timer
        }
        needsLayout = true
        needsDisplay = true
    }

    override func mouseUp(with event: NSEvent) {
        guard let press else { return }
        if dragPoint != nil {
            dragPoint = convert(event.locationInWindow, from: nil)
            return endDrag(commit: true)
        }
        self.press = nil
        if let index = entries.firstIndex(where: { $0.id == press.id }) { select(.number(index + 1)) }
    }

    private func edgeStep(_ geometry: Geometry) -> CGFloat {
        guard let dragPoint else { return 0 }
        if dragPoint.x < geometry.strip.minX + 20, offset > 0 { return -6 }
        if dragPoint.x > geometry.strip.maxX - 20, offset < geometry.limit { return 6 }
        return 0
    }

    private func scrollEdge() {
        let geometry = geometry(nil), step = edgeStep(geometry)
        guard step != 0 else { autoscroll?.invalidate(); autoscroll = nil; return }
        offset = max(0, min(geometry.limit, offset + step))
        needsDisplay = true
    }

    private func endDrag(commit: Bool) {
        animated {
            let ids = entries.map(\.id), drop = commit ? geometry(dragPoint).drop : nil, session = press?.session
            if let escape { NSEvent.removeMonitor(escape) }
            escape = nil
            autoscroll?.invalidate()
            autoscroll = nil
            if dragPoint != nil { reorder.release(.tab) }
            dragPoint = nil
            press = nil
            needsLayout = true
            needsDisplay = true
            guard let (from, to, _) = drop, let (anchor, placement) = ReorderMove.placing(ids[from], at: to <= from ? to : to + 1, in: ids) else { return }
            if let session { move(.window(session, ids[from], relativeTo: anchor, placement)) }
        }
    }

    override func scrollWheel(with event: NSEvent) {
        offset = max(0, min(geometry(nil).limit, offset + (event.scrollingDeltaX == 0 ? event.scrollingDeltaY : event.scrollingDeltaX)))
        needsLayout = true
        needsDisplay = true
    }

    func labelRect(_ index: Int) -> NSRect {
        let geometry = geometry(dragPoint)
        return label(origin(index, geometry), geometry)
    }

    private func label(_ x: CGFloat, _ geometry: Geometry) -> NSRect {
        NSRect(x: x + 14 + geometry.number, y: bounds.midY - 8, width: max(0, geometry.width - 42 - geometry.number), height: 16)
    }

    override func draw(_ dirtyRect: NSRect) {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            let paragraph = NSMutableParagraphStyle()
            paragraph.alignment = .left
            paragraph.lineBreakMode = .byTruncatingTail
            var geometry = geometry(dragPoint)
            if offset > geometry.limit {
                offset = geometry.limit
                geometry = self.geometry(dragPoint)
            }
            let tabWidth = geometry.width
            refreshHeader(geometry)
            NSGraphicsContext.saveGraphicsState()
            geometry.strip.clip()
            defer { NSGraphicsContext.restoreGraphicsState() }
            let entries = entries
            let dragged = geometry.drop?.from
            @MainActor func drawTab(_ index: Int) {
                let tab = entries[index]
                let x = presented(index, geometry)
                let rect = NSRect(x: x, y: 0, width: tabWidth, height: bounds.height)
                guard rect.intersects(bounds) else { return }
                let label = label(x, geometry)
                if geometry.number > 0 {
                    ("\(index + 1)" as NSString).draw(in: NSRect(x: x + 14, y: bounds.midY - 8, width: label.minX - x - 20, height: 14), withAttributes: [.font: NSFont.monospacedSystemFont(ofSize: 10, weight: .regular), .foregroundColor: theme.background.faint])
                }
                let status = tab.status
                let titleFont = NSFont.systemFont(ofSize: 12)
                let titleInk = tab.active || hoveredTab == index ? theme.background.ink : theme.background.secondary
                let gap: CGFloat = 5
                var trailing: [(line: CTLine, width: CGFloat, ink: NSColor)] = []
                var available = label.width
                if let unread = tab.unread {
                    let count = SidebarText(unread, font: .monospacedDigitSystemFont(ofSize: 11, weight: .semibold))
                    let width = CGFloat(ceil(CTLineGetTypographicBounds(count.line, nil, nil, nil)))
                    if available - width - gap >= 24 {
                        trailing.append((count.line, width, theme.background.ink))
                        available -= width + gap
                    }
                }
                // The names are cut first: the title keeps its width, up to half, and the count stays whole.
                if !tab.people.isEmpty {
                    let font = NSFont.systemFont(ofSize: 11)
                    func measure(_ text: String) -> CGFloat { ceil((text as NSString).size(withAttributes: [.font: font]).width) }
                    let title = ceil((tab.name as NSString).size(withAttributes: [.font: titleFont]).width)
                    let text = peopleText(tab.people, width: available - min(title, label.width / 2) - gap, measure: measure)
                    if !text.isEmpty {
                        let width = measure(text)
                        trailing.append((SidebarText(text, font: font).line, width, theme.background.secondary))
                        available -= width + gap
                    }
                }
                if !trailing.isEmpty, let context = NSGraphicsContext.current?.cgContext,
                   let title = CTLineCreateTruncatedLine(SidebarText(tab.name, font: titleFont).line, available, .end, SidebarText("…", font: titleFont).line) {
                    let baseline = label.maxY - titleFont.ascender
                    context.saveGState()
                    context.textMatrix = .identity
                    context.setFillColor(titleInk.cgColor)
                    context.textPosition = CGPoint(x: label.minX, y: baseline)
                    CTLineDraw(title, context)
                    var at = label.minX + CTLineGetTypographicBounds(title, nil, nil, nil) - CTLineGetTrailingWhitespaceWidth(title)
                    for part in trailing {
                        context.setFillColor(part.ink.cgColor)
                        context.textPosition = CGPoint(x: at + gap, y: baseline)
                        CTLineDraw(part.line, context)
                        at += gap + part.width
                    }
                    context.restoreGState()
                } else {
                    (tab.name as NSString).draw(in: label, withAttributes: [.font: titleFont, .foregroundColor: titleInk, .paragraphStyle: paragraph])
                }
                if status != .quiet && hovered != index {
                    drawStatusMark(status, at: NSPoint(x: rect.maxX - 14, y: rect.midY), flipped: false, color: theme.background.status(status))
                }
            }
            NSGraphicsContext.saveGraphicsState()
            if let drop = geometry.drop {
                let clip = NSBezierPath(rect: geometry.strip)
                clip.append(NSBezierPath(rect: NSRect(x: drop.x, y: 0, width: tabWidth, height: bounds.height)))
                clip.windingRule = .evenOdd
                clip.addClip()
            }
            for index in entries.indices where index != dragged { drawTab(index) }
            NSGraphicsContext.restoreGraphicsState()
            if let dragged { drawTab(dragged) }
        }
    }

    override func accessibilityChildren() -> [Any]? {
        let entries = entries
        let geometry = geometry(dragPoint), tabWidth = geometry.width
        let children: [Any] = entries.enumerated().map { index, tab in
            let element = NSAccessibilityElement()
            element.setAccessibilityRole(.button)
            element.setAccessibilityParent(self)
            element.setAccessibilityFrameInParentSpace(NSRect(x: origin(index, geometry), y: bounds.midY - 14, width: tabWidth, height: 28))
            let suffix = tab.status.accessibilitySuffix + (tab.unread.map { ", \($0) unread" } ?? "")
                + tab.people.map { ", \($0.long)" }.joined()
            element.setAccessibilityLabel("Window: " + tab.name + suffix)
            element.setAccessibilityValue(tab.active ? "selected" : "")
            return element
        }
        return children + [addWindow] + (closeButton.isHidden ? [] : [closeButton])
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
}

extension SidebarRow.Status {
    var accessibilitySuffix: String {
        switch self {
        case .error: " — error"
        case .waiting: " — waiting"
        case .working, .running: " — running"
        case .done: " — done"
        case .quiet, .endedClean, .endedFailed: ""
        }
    }
}
