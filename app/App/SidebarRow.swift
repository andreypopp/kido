import AppKit
import CoreText
import KoModel
import SidebarFeed

func drawStatusMark(_ status: SidebarRow.Status, at center: NSPoint, flipped: Bool, color: NSColor) {
    if status == .endedFailed {
        let path = NSBezierPath()
        path.move(to: NSPoint(x: center.x - SidebarMetrics.endedArm, y: center.y - SidebarMetrics.endedArm))
        path.line(to: NSPoint(x: center.x + SidebarMetrics.endedArm, y: center.y + SidebarMetrics.endedArm))
        path.move(to: NSPoint(x: center.x - SidebarMetrics.endedArm, y: center.y + SidebarMetrics.endedArm))
        path.line(to: NSPoint(x: center.x + SidebarMetrics.endedArm, y: center.y - SidebarMetrics.endedArm))
        path.lineWidth = SidebarMetrics.markStroke
        path.lineCapStyle = .round
        color.setStroke(); path.stroke()
    } else if status == .done || status == .endedClean {
        let direction: CGFloat = flipped ? 1 : -1
        let path = NSBezierPath()
        path.move(to: NSPoint(x: center.x - SidebarMetrics.checkArm, y: center.y + direction * 0.1))
        path.line(to: NSPoint(x: center.x - 0.9, y: center.y + direction * 2))
        path.line(to: NSPoint(x: center.x + SidebarMetrics.checkArm, y: center.y - direction * 2))
        path.lineWidth = SidebarMetrics.markStroke
        path.lineCapStyle = .round
        path.lineJoinStyle = .round
        color.setStroke(); path.stroke()
    } else {
        color.setFill(); NSBezierPath(ovalIn: NSRect(x: center.x - 3, y: center.y - 3, width: 6, height: 6)).fill()
    }
}

final class WorkingDots: NSView {
    static let width: CGFloat = 15
    #if KIDO_VISUAL
    static var visualReduceMotion: Bool?
    #endif
    private let dots = (0..<3).map { _ in CALayer() }
    var color = Chrome.defaultTheme.faint { didSet { dots.forEach { $0.backgroundColor = color.cgColor } } }
    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        for dot in dots { dot.cornerRadius = 1.5; layer?.addSublayer(dot) }
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(motionChanged), name: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
    deinit { NSWorkspace.shared.notificationCenter.removeObserver(self) }
    @objc private func motionChanged() { needsLayout = true }
    override var isHidden: Bool { didSet { needsLayout = true } }
    override func viewDidMoveToWindow() { super.viewDidMoveToWindow(); needsLayout = true }
    override func layout() {
        super.layout()
        var reduced = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        #if KIDO_VISUAL
        reduced = Self.visualReduceMotion ?? reduced
        #endif
        for (index, dot) in dots.enumerated() {
            dot.frame = NSRect(x: bounds.midX - Self.width / 2 + CGFloat(index) * 6, y: bounds.midY - 1.5, width: 3, height: 3)
            dot.backgroundColor = color.cgColor
            if reduced || isHiddenOrHasHiddenAncestor || window == nil { dot.removeAnimation(forKey: "bounce") }
            else if dot.animation(forKey: "bounce") == nil {
                let bounce = CAKeyframeAnimation(keyPath: "transform.translation.y")
                bounce.values = [0, -2, 0, 0]
                bounce.keyTimes = [0, 0.3, 0.6, 1]
                bounce.duration = 1.1
                bounce.beginTime = CACurrentMediaTime() + Double(index) * 0.18
                bounce.repeatCount = .infinity
                dot.add(bounce, forKey: "bounce")
            }
        }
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
    var preferredWidth: CGFloat { width(showing: min(6, content.count)) }
    var countWidth: CGFloat { width(showing: 0) }
    var metrics: SidebarMetrics { didSet { needsDisplay = true } }
    var theme = Chrome.defaultTheme { didSet { needsDisplay = true } }
    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    init(_ metrics: SidebarMetrics) { self.metrics = metrics; super.init(frame: .zero) }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
    private func width(showing count: Int) -> CGFloat {
        guard !content.isEmpty else { return 0 }
        let extra = content.count - count
        let dots = CGFloat(max(0, count * 10 - 4))
        return dots + (extra > 0 ? (count > 0 ? 6 : 0) + ceil(("+\(extra)" as NSString).size(withAttributes: [.font: metrics.code]).width) : 0)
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
                       y: bounds.midY + SidebarText("0", font: metrics.code).bounds.midY - metrics.code.ascender)
    }
    override func draw(_ dirtyRect: NSRect) {
        guard !content.isEmpty, fittingWidth(bounds.width) > 0 else { return }
        let count = circleCount
        for (index, child) in content.prefix(count).enumerated() {
            drawStatusMark(child.status, at: NSPoint(x: 3 + CGFloat(index * 10), y: bounds.midY), flipped: true, color: theme.status(child.status))
        }
        if content.count > count {
            SidebarText("+\(content.count - count)", font: metrics.code).draw(
                at: NSPoint(x: countTextOrigin.x, y: countTextOrigin.y + metrics.code.ascender), color: theme.faint)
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
    final class CloseButton: ActionButton {
        var ink = Chrome.defaultTheme.ink { didSet { needsDisplay = true } }
        private let glyph: CGPath? = {
            let font = NSFont.systemFont(ofSize: 12) as CTFont
            var character: UniChar = 0x00d7
            var glyph: CGGlyph = 0
            guard CTFontGetGlyphsForCharacters(font, &character, &glyph, 1) else { return nil }
            return CTFontCreatePathForGlyph(font, glyph, nil)
        }()
        override func draw(_ dirtyRect: NSRect) {
            guard let glyph, let context = NSGraphicsContext.current?.cgContext else { return }
            NSGraphicsContext.saveGraphicsState()
            defer { NSGraphicsContext.restoreGraphicsState() }
            let inkBounds = glyph.boundingBoxOfPath
            context.translateBy(x: bounds.maxX - inkBounds.maxX, y: bounds.midY + inkBounds.midY)
            context.scaleBy(x: 1, y: -1)
            ink.setFill()
            context.addPath(glyph)
            context.fillPath()
        }
    }
    static let id = NSUserInterfaceItemIdentifier("cell")
    var press: () -> Void = {}
    var gap: CGFloat = 0 { didSet { needsLayout = true; needsDisplay = true } }
    var metrics: SidebarMetrics {
        didSet {
            guard metrics != oldValue else { return }
            children.metrics = metrics
            clockWidth = (clock as NSString).size(withAttributes: [.font: metrics.code]).width
            runtimeText = row?.runtime.map(suffixText)
            needsLayout = true
            needsDisplay = true
        }
    }
    private var row: SidebarRow?
    private(set) var clock = ""
    private var clockWidth: CGFloat = 0
    private var center: CGFloat {
        gap + metrics.top + metrics.regular.ascender - metrics.regular.capHeight / 2
    }
    var clockRect: NSRect {
        NSRect(x: bounds.width - 8 - metrics.markWidth(row?.status ?? .quiet) - 6 - clockWidth, y: center + SidebarText("0", font: metrics.code).bounds.midY - metrics.code.ascender,
               width: clockWidth, height: metrics.code.boundingRectForFont.height)
    }
    #if KIDO_VISUAL
    private(set) var visualClockDirtyRect = NSRect.zero
    #endif
    var terminalDark = false
    var theme = Chrome.defaultTheme {
        didSet {
            guard theme != oldValue else { return }
            children.theme = theme
            close.ink = theme.ink
            alphaValue = appearanceState == .outage || refusesPaneDrag ? theme.outageAlpha : 1
            runtimeText = row?.runtime.map(suffixText)
            needsDisplay = true
        }
    }
    var appearanceState = SessionMenuRow.Availability.ready { didSet { alphaValue = appearanceState == .outage || refusesPaneDrag ? theme.outageAlpha : 1; updateClose(); needsDisplay = true } }
    var refusesPaneDrag = false { didSet { alphaValue = appearanceState == .outage || refusesPaneDrag ? theme.outageAlpha : 1 } }
    private var pending = false
    private var closable: Bool { row?.target != nil || row?.closing != nil }
    private(set) var runtimeText: NSAttributedString?
    let close = CloseButton()
    let children: SidebarChildren
    let disclosure = SidebarDisclosure(frame: .zero)
    private var hovered = false
    override var isFlipped: Bool { true }
    override func mouseEntered(with event: NSEvent) { hovered = geometry.markHit.contains(convert(event.locationInWindow, from: nil)); updateClose() }
    override func mouseExited(with event: NSEvent) { hovered = false; updateClose() }
    private func updateClose() {
        close.isHidden = !hovered || !closable || pending || appearanceState == .outage
        needsDisplay = true
    }
    private var selected: Bool {
        row.map { $0.clickTarget != nil || $0.expandable } == true && (superview as? NSTableRowView)?.isSelected == true
            && (enclosingScrollView?.documentView as? Table)?.keyboardSelection == true
            && window?.firstResponder === enclosingScrollView?.documentView
    }
    private struct Geometry {
        var content = NSRect.zero
        var number = NSRect.zero
        var title = NSRect.zero
        var titleText = ""
        var suffix = NSRect.zero
        var cluster = NSRect.zero
        var chevron = NSRect.zero
        var disclosureHit = NSRect.zero
        var clock = NSRect.zero
        var names = NSRect.zero
        var namesText = ""
        var close = NSRect.zero
        var markHit = NSRect.zero
        var second = NSRect.zero
        var dot = NSPoint.zero
    }
    private var geometry = Geometry()
    #if KIDO_VISUAL
    var visualTitleRect: NSRect { geometry.title }
    var visualNumberRect: NSRect { geometry.number }
    var visualTitle: String { geometry.titleText }
    var visualChevronRect: NSRect { geometry.chevron }
    var visualMarkCenter: NSPoint { geometry.dot }
    #endif
    private func rowGeometry() -> Geometry {
        guard let row else { return Geometry() }
        var g = Geometry()
        let y = gap + metrics.top
        g.content = NSRect(x: 0, y: gap, width: bounds.width, height: max(0, bounds.height - gap))
        g.dot = NSPoint(x: bounds.width - 8 - metrics.markWidth(row.status) / 2, y: center)
        g.close = NSRect(x: bounds.width - 8 - 12, y: center - 6, width: 12, height: 12)
        g.markHit = g.close.union(NSRect(x: g.dot.x - metrics.markWidth(row.status) / 2, y: center - 3, width: metrics.markWidth(row.status), height: 6))
        g.clock = clockRect
        var end = (clock.isEmpty ? g.dot.x - metrics.markWidth(row.status) / 2 : g.clock.minX) - 8
        let leading = metrics.leading(row)
        let available = max(0, end - leading)
        let font = metrics.regular
        let natural = ceil((row.title as NSString).size(withAttributes: [.font: font]).width)
        let foldWidth = disclosure.expanded ? metrics.openFoldWidth : metrics.closedFoldWidth
        let disclosureWidth: CGFloat = row.expandable ? 6 + foldWidth : 0
        let suffixWidth = min(max(0, available - disclosureWidth), runtimeText.map { 16 + ceil($0.size().width) } ?? 0)
        let clusterWidth = children.fittingWidth(max(0, available - disclosureWidth - suffixWidth - metrics.title - 6))
        var room = max(0, available - disclosureWidth - suffixWidth - (clusterWidth > 0 ? clusterWidth + 6 : 0))
        if !row.people.isEmpty {
            func measure(_ text: String) -> CGFloat { ceil((text as NSString).size(withAttributes: [.font: metrics.tail]).width) }
            g.namesText = peopleText(row.people, width: room - min(natural, room / 2) - 8, measure: measure)
            if !g.namesText.isEmpty {
                let width = measure(g.namesText)
                g.names = NSRect(x: end - width, y: y, width: width, height: metrics.titleLine)
                end -= width + 8
                room -= width + 8
            }
        }
        let titleWidth = min(natural, room)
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
        let chevronWidth: CGFloat = row.expandable ? min(foldWidth, max(0, end)) : 0
        g.chevron = NSRect(x: max(0, min(g.suffix.maxX + 6, end - chevronWidth)), y: center - metrics.titleLine / 2, width: chevronWidth, height: metrics.titleLine)
        g.cluster = NSRect(x: g.chevron.maxX + 4, y: center - 6, width: clusterWidth, height: 12)
        g.disclosureHit = NSRect(x: g.chevron.minX, y: center - metrics.titleLine / 2,
                                 width: chevronWidth + (clusterWidth > 0 ? 4 + clusterWidth : 0), height: metrics.titleLine)
        let numberFont = metrics.code
        if case .first(let number) = row.placement {
            let width = ("\(number)" as NSString).size(withAttributes: [.font: numberFont]).width
            g.number = NSRect(x: metrics.numberRight - width, y: y + metrics.regular.ascender - numberFont.ascender, width: width, height: metrics.titleLine)
        }
        g.second = NSRect(x: leading, y: y + metrics.titleLine, width: max(0, bounds.width - 10 - leading), height: metrics.detailLine)
        return g
    }

    init(_ metrics: SidebarMetrics) {
        self.metrics = metrics
        children = SidebarChildren(metrics)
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
        toolTip = row.runtime?.failure ?? (row.people.isEmpty ? nil : row.people.map(\.tooltip).joined(separator: "\n"))
        runtimeText = row.runtime.map(suffixText)
        let folded = row.hidden.isEmpty ? "" : "\(row.hidden.count) folded children"
        let label = row.label.map { label in
            if case .pane = row.kind { return "\(label) unread" }
            return label
        }
        setAccessibilityLabel([row.title, label, row.runtime.map { "runtime " + $0.name }, row.people.map(\.long).joined(separator: ", "), row.secondText, folded, row.indicatorDescription].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ", "))
        setAccessibilityValue(nil)
        updateClock(now: now)
        needsLayout = true
        needsDisplay = true
    }
    func updateClock(now: Int) {
        guard let row else { return }
        // The names take the elapsed time's place.
        let next = row.label ?? (row.people.isEmpty ? row.started.map { sidebarElapsed(started: $0, now: now) } : nil) ?? ""
        guard next != clock else { return }
        let oldWidth = clockWidth
        clockWidth = (next as NSString).size(withAttributes: [.font: metrics.code]).width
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
        if closable { addTrackingArea(NSTrackingArea(rect: geometry.markHit, options: [.mouseEnteredAndExited, .activeAlways], owner: self)) }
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
            switch row.focus {
            case .none:
                if row.grouped {
                    theme.strong.setFill()
                    NSRect(x: 0, y: gap, width: 2, height: g.content.height).fill()
                }
            case .within:
                theme.childBand.setFill()
                g.content.fill()
                theme.childBar.setFill()
                NSRect(x: 0, y: gap, width: 2, height: g.content.height).fill()
            case .selected:
                theme.band.setFill()
                g.content.fill()
                theme.accent.setFill()
                NSRect(x: 0, y: gap, width: 3, height: g.content.height).fill()
            }
            if selected {
                Chrome.strokeSelection(g.content, color: theme.accent)
            }
            let paragraph = NSMutableParagraphStyle()
            paragraph.lineBreakMode = .byTruncatingTail
            let context = NSGraphicsContext.current?.cgContext
            context?.setAlpha(pending ? 0.5 : 1)
            let font = metrics.regular
            if dirtyRect.intersects(g.title), g.title.width >= ceil(("…" as NSString).size(withAttributes: [.font: font]).width) {
                SidebarText(g.titleText, font: font).draw(at: NSPoint(x: g.title.minX, y: g.title.minY + font.ascender), color: theme.titleInk(row))
            }
            if dirtyRect.intersects(g.number), case .first(let number) = row.placement {
                SidebarText("\(number)", font: metrics.code).draw(at: NSPoint(x: g.number.minX, y: g.number.minY + metrics.code.ascender), color: theme.faint)
            }
            if dirtyRect.intersects(g.suffix), let mark = row.runtime, let text = runtimeText, g.suffix.width > 6 {
                Chrome.drawRuntimeSwatch(mark, at: NSPoint(x: g.suffix.minX + 9, y: g.dot.y), dark: terminalDark)
                text.draw(in: NSRect(x: g.suffix.minX + 16, y: g.suffix.minY + metrics.detailBaseline, width: max(0, g.suffix.width - 16), height: metrics.titleLine))
            }
            if row.expandable, dirtyRect.intersects(g.chevron) {
                let text = SidebarText(disclosure.expanded ? "⌄" : "›", font: metrics.code)
                if let runs = CTLineGetGlyphRuns(text.line) as? [CTRun],
                   let run = runs.first, CTRunGetGlyphCount(run) == 1,
                   let font = (CTRunGetAttributes(run) as NSDictionary)[kCTFontAttributeName] as? NSFont,
                   let context {
                    var glyph: CGGlyph = 0
                    CTRunGetGlyphs(run, CFRange(location: 0, length: 1), &glyph)
                    if let path = CTFontCreatePathForGlyph(font as CTFont, glyph, nil) {
                        NSGraphicsContext.saveGraphicsState()
                        context.translateBy(x: g.chevron.minX, y: g.dot.y + path.boundingBoxOfPath.midY)
                        context.scaleBy(x: 1, y: -1)
                        context.setFillColor(theme.faint.cgColor)
                        context.addPath(path)
                        context.fillPath()
                        NSGraphicsContext.restoreGraphicsState()
                    }
                }
            }
            if !row.people.isEmpty, dirtyRect.intersects(g.names) {
                SidebarText(g.namesText, font: metrics.tail).draw(at: NSPoint(x: g.names.minX, y: g.names.minY + font.ascender), color: theme.secondary)
            }
            if dirtyRect.intersects(g.second) {
                (row.secondText as NSString).draw(in: g.second, withAttributes: [.font: metrics.tail, .foregroundColor: row.status == .error ? theme.error : theme.secondary, .paragraphStyle: paragraph])
            }
            context?.setAlpha(1)
            if dirtyRect.intersects(g.clock) {
                let ink = if row.label == nil { theme.faint }
                    else if case .pane = row.kind { theme.ink }
                    else { row.colour.map { theme.recordInk($0) } ?? theme.faint }
                SidebarText(clock, font: metrics.code).draw(at: NSPoint(x: g.clock.minX, y: g.clock.minY + metrics.code.ascender), color: ink)
            }
            if row.status != .quiet, close.isHidden, dirtyRect.intersects(g.close) {
                context?.setAlpha(pending ? 0.5 : 1)
                drawStatusMark(row.status, at: g.dot, flipped: true, color: theme.status(row.status))
            }
        }
    }
    // The runtime's name after the title, with its state when it is not up.
    fileprivate func suffixText(_ mark: RuntimeMark) -> NSAttributedString {
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineBreakMode = .byTruncatingTail
        let attributes: [NSAttributedString.Key: Any] = [.font: metrics.tail, .foregroundColor: theme.secondary, .paragraphStyle: paragraph]
        let text = NSMutableAttributedString(string: mark.name + (mark.state == .starting ? " · " + mark.stateWord : ""), attributes: attributes)
        if mark.failure != nil {
            text.append(NSAttributedString(string: " · " + mark.stateWord, attributes: attributes.merging([.foregroundColor: Chrome.errorText]) { $1 }))
        }
        return text
    }
}
