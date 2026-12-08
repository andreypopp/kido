import AppKit
import KoModel
import SidebarFeed

func drawStatusMark(_ status: SidebarRow.Status, at center: NSPoint, flipped: Bool, alpha: CGFloat = 1) {
    let sourceColor: NSColor = switch status {
    case .quiet: Chrome.sidebarIdleCircle
    case .endedClean, .endedFailed: Chrome.inkSecondary
    case .running, .done: Chrome.statusRunning
    case .waiting: Chrome.statusWaiting
    case .error: Chrome.statusError
    }
    let color = Chrome.sidebarStatus(sourceColor, alpha: alpha)
    if status == .endedFailed {
        let path = NSBezierPath()
        path.move(to: NSPoint(x: center.x - 2.2, y: center.y - 2.2))
        path.line(to: NSPoint(x: center.x + 2.2, y: center.y + 2.2))
        path.move(to: NSPoint(x: center.x - 2.2, y: center.y + 2.2))
        path.line(to: NSPoint(x: center.x + 2.2, y: center.y - 2.2))
        path.lineWidth = 2
        path.lineCapStyle = .round
        color.setStroke(); path.stroke()
    } else if status == .done || status == .endedClean {
        let direction: CGFloat = flipped ? 1 : -1
        let path = NSBezierPath()
        path.move(to: NSPoint(x: center.x - 2.8, y: center.y + direction * 0.1))
        path.line(to: NSPoint(x: center.x - 0.9, y: center.y + direction * 2))
        path.line(to: NSPoint(x: center.x + 2.8, y: center.y - direction * 2))
        path.lineWidth = 2
        path.lineCapStyle = .round
        path.lineJoinStyle = .round
        color.setStroke(); path.stroke()
    } else {
        color.setFill(); NSBezierPath(ovalIn: NSRect(x: center.x - 3, y: center.y - 3, width: 6, height: 6)).fill()
    }
}

final class SidebarDisclosure: NSControl {
    var invoke: () -> Void = {}
    var expanded = false
    override var acceptsFirstResponder: Bool { false }
    override func mouseDown(with event: NSEvent) { invoke() }
    override func resetCursorRects() { addCursorRect(bounds, cursor: .pointingHand) }
    override func accessibilityRole() -> NSAccessibility.Role? { .disclosureTriangle }
    override func accessibilityValue() -> Any? { expanded ? 1 : 0 }
    override func accessibilityPerformPress() -> Bool { invoke(); return true }
    override func accessibilityCustomActions() -> [NSAccessibilityCustomAction]? {
        [NSAccessibilityCustomAction(name: expanded ? "Collapse" : "Expand") { [weak self] in self?.invoke(); return true }]
    }
}

final class SidebarChildren: NSView {
    var content: [SidebarRow.HiddenChild] = [] { didSet { needsDisplay = true } }
    var maximumDots = 6 { didSet { needsDisplay = true } }
    var outage = false { didSet { needsDisplay = true } }
    var preferredWidth: CGFloat { width(showing: min(6, content.count)) }
    var countWidth: CGFloat { width(showing: 0) }
    var metrics: SidebarMetrics { didSet { needsDisplay = true } }
    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    init(_ metrics: SidebarMetrics) { self.metrics = metrics; super.init(frame: .zero) }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
    private func width(showing count: Int) -> CGFloat {
        guard !content.isEmpty else { return 0 }
        let extra = content.count - count
        let dots = CGFloat(max(0, count * 10 - 4))
        return dots + (extra > 0 ? (count > 0 ? 6 : 0) + ceil(("+\(extra)" as NSString).size(withAttributes: [.font: metrics.clock]).width) : 0)
    }
    func fittingWidth(_ available: CGFloat) -> CGFloat {
        guard !content.isEmpty else { return 0 }
        for count in stride(from: min(maximumDots, content.count), through: 0, by: -1) {
            let width = width(showing: count)
            if width <= available { return width }
        }
        return 0
    }
    var circleCount: Int {
        var count = min(maximumDots, content.count)
        while count > 0 && width(showing: count) > bounds.width { count -= 1 }
        return count
    }
    var countTextOrigin: NSPoint {
        let count = circleCount
        return NSPoint(x: CGFloat(count > 0 ? count * 10 + 2 : 0),
                       y: metrics.capitalBaseline(metrics.clock, center: bounds.midY) - metrics.clock.ascender)
    }
    override func draw(_ dirtyRect: NSRect) {
        guard !content.isEmpty, fittingWidth(bounds.width) > 0 else { return }
        let count = circleCount
        NSGraphicsContext.saveGraphicsState()
        if outage { NSGraphicsContext.current?.cgContext.setAlpha(Chrome.sidebarOutageAlpha) }
        for (index, child) in content.prefix(count).enumerated() {
            drawStatusMark(child.status, at: NSPoint(x: 3 + CGFloat(index * 10), y: bounds.midY), flipped: true)
        }
        NSGraphicsContext.restoreGraphicsState()
        if content.count > count {
            ("+\(content.count - count)" as NSString).draw(at: countTextOrigin,
                withAttributes: [.font: metrics.clock, .foregroundColor: Chrome.inkSecondary])
        }
    }
}

final class SidebarSelectionRow: NSTableRowView {
    override var frame: NSRect {
        get { super.frame }
        set { super.frame = superview?.backingAlignedRect(newValue, options: .alignAllEdgesNearest) ?? newValue }
    }
    override func drawSelection(in dirtyRect: NSRect) {}
    override var isSelected: Bool { didSet { subviews.forEach { $0.needsLayout = true; $0.needsDisplay = true } } }
}

final class SidebarCell: NSTableCellView {
    static let id = NSUserInterfaceItemIdentifier("cell")
    var press: () -> Void = {}
    var gap: CGFloat = 0 { didSet { needsLayout = true; needsDisplay = true } }
    var metrics: SidebarMetrics {
        didSet {
            guard metrics != oldValue else { return }
            children.metrics = metrics
            close.image = NSImage(systemSymbolName: "xmark", accessibilityDescription: nil)?.withSymbolConfiguration(.init(pointSize: metrics.closeGlyph, weight: .regular, scale: .medium))
            clockWidth = (clock as NSString).size(withAttributes: [.font: metrics.clock]).width
            runtimeText = row?.runtime.map(suffixText)
            needsLayout = true
            needsDisplay = true
        }
    }
    private var row: SidebarRow?
    private(set) var clock = ""
    private var clockWidth: CGFloat = 0
    private var center: CGFloat {
        gap + metrics.paneHeight / 2
    }
    var clockRect: NSRect {
        NSRect(x: bounds.width - 20 - clockWidth, y: metrics.capitalBaseline(metrics.clock, center: center) - metrics.clock.ascender,
               width: clockWidth, height: metrics.clock.boundingRectForFont.height)
    }
    #if KIDO_VISUAL
    private(set) var visualClockDirtyRect = NSRect.zero
    #endif
    var terminalDark = false
    var appearanceState = SessionMenuRow.Availability.ready { didSet { children.outage = appearanceState == .outage; updateClose(); needsDisplay = true } }
    private var pending = false
    private var closable: Bool { row?.target != nil || row?.closing != nil }
    private(set) var runtimeText: NSAttributedString?
    let close: IconButton
    let children: SidebarChildren
    let disclosure = SidebarDisclosure(frame: .zero)
    private var hovered = false
    override var isFlipped: Bool { true }
    override func mouseEntered(with event: NSEvent) { hovered = close.frame.contains(convert(event.locationInWindow, from: nil)); updateClose() }
    override func mouseExited(with event: NSEvent) { hovered = false; updateClose() }
    private func updateClose() { close.isHidden = !hovered || !closable || pending || appearanceState == .outage; needsDisplay = true }
    private var selected: Bool {
        row.map { $0.clickTarget != nil || $0.expandable } == true && (superview as? NSTableRowView)?.isSelected == true
            && (enclosingScrollView?.documentView as? Table)?.keyboardSelection == true
            && window?.firstResponder === enclosingScrollView?.documentView
    }
    private struct Geometry {
        var content = NSRect.zero
        var number = NSRect.zero
        var icon = NSRect.zero
        var title = NSRect.zero
        var titleText = ""
        var suffix = NSRect.zero
        var cluster = NSRect.zero
        var chevron = NSRect.zero
        var disclosureHit = NSRect.zero
        var clock = NSRect.zero
        var close = NSRect.zero
        var second = NSRect.zero
        var dot = NSPoint.zero
    }
    private var geometry = Geometry()
    #if KIDO_VISUAL
    var visualTitleRect: NSRect { geometry.title }
    var visualNumberRect: NSRect { geometry.number }
    var visualTitle: String { geometry.titleText }
    var visualChevronRect: NSRect { geometry.chevron }
    #endif
    private func rowGeometry() -> Geometry {
        guard let row else { return Geometry() }
        var g = Geometry()
        let y = gap + metrics.top
        g.content = NSRect(x: 0, y: gap, width: bounds.width, height: max(0, bounds.height - gap))
        g.dot = NSPoint(x: bounds.width - metrics.indicatorTrailing, y: center)
        g.close = NSRect(x: g.dot.x - 6, y: center - 6, width: 12, height: 12)
        g.clock = clockRect
        let end = (clock.isEmpty ? g.dot.x - 3 : g.clock.minX) - 8
        let leading = metrics.leading(row)
        let available = max(0, end - leading)
        let font = row.focused || selected ? metrics.selected : metrics.regular
        let natural = ceil((row.title as NSString).size(withAttributes: [.font: font]).width)
        let disclosureWidth: CGFloat = row.expandable ? 13 : 0
        let suffixWidth = min(max(0, available - disclosureWidth), runtimeText.map { 16 + ceil($0.size().width) } ?? 0)
        let clusterWidth = children.fittingWidth(max(0, available - disclosureWidth - suffixWidth - metrics.title - 6))
        let titleWidth = min(natural, max(0, available - disclosureWidth - suffixWidth - (clusterWidth > 0 ? clusterWidth + 6 : 0)))
        g.titleText = row.title
        if natural > titleWidth {
            let letters = Array(row.title)
            var lower = 0, upper = letters.count
            while lower < upper {
                let middle = (lower + upper + 1) / 2
                let text = String(letters.prefix(middle)) + "…"
                if ceil((text as NSString).size(withAttributes: [.font: font]).width) <= titleWidth { lower = middle } else { upper = middle - 1 }
            }
            g.titleText = ceil(("…" as NSString).size(withAttributes: [.font: font]).width) <= titleWidth ? String(letters.prefix(lower)) + "…" : ""
        }
        let drawnWidth = ceil((g.titleText as NSString).size(withAttributes: [.font: font]).width)
        g.title = NSRect(x: leading, y: y, width: drawnWidth, height: metrics.titleLine)
        g.suffix = NSRect(x: g.title.maxX, y: y, width: suffixWidth, height: metrics.titleLine)
        let chevronWidth: CGFloat = row.expandable ? min(8, max(0, end)) : 0
        g.chevron = NSRect(x: max(0, min(g.suffix.maxX + 5, end - chevronWidth)), y: center - 4, width: chevronWidth, height: 8)
        g.cluster = NSRect(x: g.chevron.maxX + 6, y: center - 6, width: clusterWidth, height: 12)
        g.disclosureHit = NSRect(x: g.chevron.minX, y: center - metrics.titleLine / 2,
                                 width: chevronWidth + (clusterWidth > 0 ? 6 + clusterWidth : 0), height: metrics.titleLine)
        let numberFont = NSFont.monospacedDigitSystemFont(ofSize: metrics.detail, weight: .semibold)
        if case .first(let number) = row.placement {
            let width = ("\(number)" as NSString).size(withAttributes: [.font: numberFont]).width
            g.number = NSRect(x: 10 + metrics.numberWidth - width, y: metrics.capitalBaseline(numberFont, center: center) - numberFont.ascender, width: width, height: metrics.titleLine)
        }
        g.icon = NSRect(x: leading - 6 - metrics.title, y: center - metrics.title / 2, width: metrics.title, height: metrics.title)
        g.second = NSRect(x: leading, y: y + metrics.titleLine, width: max(0, bounds.width - 10 - leading), height: metrics.detailLine)
        return g
    }

    init(_ metrics: SidebarMetrics) {
        self.metrics = metrics
        children = SidebarChildren(metrics)
        close = IconButton("xmark", "Close pane", size: metrics.closeGlyph, hoverStyle: .close)
        super.init(frame: .zero)
        identifier = Self.id
        autoresizingMask = [.width, .height]
        focusRingType = .none
        addSubview(close)
        addSubview(children)
        children.setAccessibilityElement(false)
        addSubview(disclosure)
        disclosure.setAccessibilityElement(true)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
    override func accessibilityPerformPress() -> Bool {
        guard row?.pick != nil else { return false }
        press()
        return true
    }
    func disclosureContains(_ point: NSPoint, from view: NSView) -> Bool {
        layoutSubtreeIfNeeded()
        return !disclosure.isHidden && geometry.disclosureHit.contains(convert(point, from: view))
    }
    func configure(_ row: SidebarRow, now: Int, closing: Bool = false) {
        self.row = row
        pending = closing
        children.content = row.hidden
        disclosure.isHidden = !row.expandable
        if case .branch(let expanded, _) = row.disclosure { disclosure.expanded = expanded }
        disclosure.setAccessibilityLabel(row.title)
        updateClose()
        close.setAccessibilityLabel(row.target != nil ? "Close pane: " + row.title : row.title)
        close.toolTip = row.target != nil ? "Close pane" : nil
        close.setAccessibilityCustomActions(row.target != nil ? [] : [NSAccessibilityCustomAction(name: "Close") { [weak self] in self?.close.invoke(); return true }])
        setAccessibilityElement(true)
        setAccessibilityRole(row.expandable ? .group : row.pick == nil ? .staticText : .button)
        setAccessibilityChildren(row.expandable ? [disclosure, close] : [close])
        toolTip = row.runtime?.failure
        runtimeText = row.runtime.map(suffixText)
        let folded = row.hidden.isEmpty ? "" : "\(row.hidden.count) folded children"
        setAccessibilityLabel([row.title, row.runtime.map { "runtime " + $0.name }, row.secondText, folded, row.indicatorDescription].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ", "))
        setAccessibilityValue(nil)
        updateClock(now: now)
        needsLayout = true
        needsDisplay = true
    }
    func updateClock(now: Int) {
        guard let row else { return }
        let next = row.started.map { sidebarElapsed(started: $0, now: now) } ?? ""
        guard next != clock else { return }
        let oldWidth = clockWidth
        clockWidth = (next as NSString).size(withAttributes: [.font: metrics.clock]).width
        clock = next
        let dirty = oldWidth == clockWidth ? clockRect : NSRect(x: metrics.leading(row), y: gap + metrics.top, width: max(0, bounds.width - metrics.leading(row)), height: metrics.titleLine)
        #if KIDO_VISUAL
        visualClockDirtyRect = dirty
        #endif
        if oldWidth != clockWidth { needsLayout = true }
        setNeedsDisplay(dirty)
    }
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        if closable { addTrackingArea(NSTrackingArea(rect: close.frame, options: [.mouseEnteredAndExited, .activeAlways], owner: self)) }
    }
    override func layout() {
        super.layout()
        geometry = rowGeometry()
        let g = geometry
        close.frame = g.close
        children.frame = g.cluster
        disclosure.frame = g.disclosureHit
        children.isHidden = children.content.isEmpty || g.cluster.width == 0
        updateTrackingAreas()
    }
    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        needsLayout = true
    }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
    override func draw(_ dirtyRect: NSRect) {
        layoutSubtreeIfNeeded()
        guard let row, dirtyRect.intersects(geometry.content) else { return }
        effectiveAppearance.performAsCurrentDrawingAppearance {
            NSGraphicsContext.saveGraphicsState()
            defer { NSGraphicsContext.restoreGraphicsState() }
            let g = geometry
            NSBezierPath(rect: g.content).addClip()
            if let block = row.block, block != .single {
                let top: CGFloat = block == .last || block == .middle ? -6 : 0
                let bottom: CGFloat = block == .first || block == .middle ? 6 : 0
                Chrome.windowSelection.setFill()
                NSBezierPath(roundedRect: NSRect(x: 0, y: gap + top, width: bounds.width, height: g.content.height - top + bottom), xRadius: 6, yRadius: 6).fill()
            }
            if row.focused || selected {
                Chrome.rowSelection.setFill()
                NSBezierPath(roundedRect: g.content, xRadius: 6, yRadius: 6).fill()
            }
            let paragraph = NSMutableParagraphStyle()
            paragraph.lineBreakMode = .byTruncatingTail
            let context = NSGraphicsContext.current?.cgContext
            context?.setAlpha(pending ? 0.5 : 1)
            let font = row.focused || selected ? metrics.selected : metrics.regular
            if dirtyRect.intersects(g.title), g.title.width >= ceil(("…" as NSString).size(withAttributes: [.font: font]).width) {
                (g.titleText as NSString).draw(in: g.title, withAttributes: [.font: font, .foregroundColor: row.quietShell || appearanceState == .outage ? Chrome.inkSecondary : Chrome.ink, .paragraphStyle: paragraph])
            }
            let symbol: String? = switch row.symbol {
            case .agent: "bubble.left"
            case .terminal: "terminal"
            case .none: nil
            }
            if dirtyRect.intersects(g.icon), let symbol, let image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)?.withSymbolConfiguration(.init(pointSize: metrics.title * 0.7, weight: .medium).applying(.init(hierarchicalColor: row.focused ? Chrome.ink : Chrome.inkSecondary))) {
                let size = image.size
                image.draw(in: NSRect(x: g.icon.minX + (metrics.title - size.width) / 2, y: center - size.height / 2, width: size.width, height: size.height), from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
            }
            if dirtyRect.intersects(g.number), case .first(let number) = row.placement {
                let numberParagraph = NSMutableParagraphStyle()
                numberParagraph.alignment = .right
                ("\(number)" as NSString).draw(in: g.number, withAttributes: [.font: NSFont.monospacedDigitSystemFont(ofSize: metrics.detail, weight: .semibold), .foregroundColor: row.block != nil ? Chrome.ink : Chrome.inkTertiary, .paragraphStyle: numberParagraph])
            }
            if dirtyRect.intersects(g.suffix), let mark = row.runtime, let text = runtimeText, g.suffix.width > 6 {
                Chrome.drawRuntimeSwatch(mark, at: NSPoint(x: g.suffix.minX + 9, y: g.dot.y), dark: terminalDark)
                text.draw(in: NSRect(x: g.suffix.minX + 16, y: g.suffix.minY + metrics.detailBaseline, width: max(0, g.suffix.width - 16), height: metrics.titleLine))
            }
            if row.expandable, dirtyRect.intersects(g.chevron) {
                let points: [NSPoint] = disclosure.expanded
                    ? [.init(x: 2, y: 3.5), .init(x: 5, y: 6.5), .init(x: 8, y: 3.5)]
                    : [.init(x: 3.5, y: 2), .init(x: 6.5, y: 5), .init(x: 3.5, y: 8)]
                let path = NSBezierPath()
                for (index, point) in points.enumerated() {
                    let point = NSPoint(x: g.chevron.minX + point.x * 0.8, y: g.chevron.minY + point.y * 0.8)
                    if index == 0 { path.move(to: point) } else { path.line(to: point) }
                }
                path.lineWidth = 1.36
                path.lineCapStyle = .round
                path.lineJoinStyle = .round
                Chrome.inkSecondary.setStroke()
                path.stroke()
            }
            if dirtyRect.intersects(g.second) {
                (row.secondText as NSString).draw(in: g.second, withAttributes: [.font: metrics.tail, .foregroundColor: Chrome.inkSecondary, .paragraphStyle: paragraph])
            }
            context?.setAlpha(1)
            if dirtyRect.intersects(g.clock) {
                (clock as NSString).draw(at: g.clock.origin, withAttributes: [.font: metrics.clock, .foregroundColor: Chrome.inkSecondary])
            }
            if close.isHidden, dirtyRect.intersects(g.close) {
                context?.setAlpha(pending ? 0.5 : 1)
                drawStatusMark(row.status, at: g.dot, flipped: true, alpha: appearanceState == .outage ? Chrome.sidebarOutageAlpha : 1)
            }
        }
    }
    // The runtime's name after the title, with its state when it is not up.
    fileprivate func suffixText(_ mark: RuntimeMark) -> NSAttributedString {
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineBreakMode = .byTruncatingTail
        let attributes: [NSAttributedString.Key: Any] = [.font: metrics.tail, .foregroundColor: Chrome.inkSecondary, .paragraphStyle: paragraph]
        let text = NSMutableAttributedString(string: mark.name + (mark.state == .starting ? " · " + mark.stateWord : ""), attributes: attributes)
        if mark.failure != nil {
            text.append(NSAttributedString(string: " · " + mark.stateWord, attributes: attributes.merging([.foregroundColor: Chrome.errorText]) { $1 }))
        }
        return text
    }
}
