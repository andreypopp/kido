import AppKit
import KoModel
import SidebarFeed

func drawStatusMark(_ status: SidebarRow.Status, at center: NSPoint, flipped: Bool) {
    let color: NSColor = switch status {
    case .quiet: Chrome.sidebarIdleCircle
    case .endedClean, .endedFailed: Chrome.inkSecondary
    case .running, .done: Chrome.statusRunning
    case .waiting: Chrome.statusWaiting
    case .error: Chrome.statusError
    }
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

final class SidebarChildren: NSView {
    var content: [SidebarRow.HiddenChild] = [] { didSet { needsDisplay = true } }
    var metrics: SidebarMetrics { didSet { needsDisplay = true } }
    private let limit = 6
    private var name: String? { content.count == 1 ? content[0].title : nil }
    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    init(_ metrics: SidebarMetrics) { self.metrics = metrics; super.init(frame: .zero) }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
    private func width(showing count: Int) -> CGFloat {
        if content.isEmpty { return 0 }
        if let name, count == 1 { return ceil((name as NSString).size(withAttributes: [.font: metrics.tail]).width) + 12 }
        let extra = content.count - count
        return CGFloat(count * 10) + (extra > 0 ? (count > 0 ? 2 : 0) + ceil(("+\(extra)" as NSString).size(withAttributes: [.font: metrics.clock]).width) + 2 : 0)
    }
    func fittingWidth(_ available: CGFloat) -> CGFloat {
        guard !content.isEmpty else { return 0 }
        if name != nil { return available >= 8 ? min(available, width(showing: 1)) : 0 }
        for count in stride(from: min(limit, content.count), through: 0, by: -1) {
            let width = width(showing: count)
            if width <= available { return width }
        }
        return 0
    }
    var circleCount: Int {
        var count = min(limit, content.count)
        if name == nil { while count > 0 && width(showing: count) > bounds.width { count -= 1 } }
        return count
    }
    override func draw(_ dirtyRect: NSRect) {
        guard !content.isEmpty else { return }
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineBreakMode = .byTruncatingTail
        func caption(_ text: String, x: CGFloat, width: CGFloat, font: NSFont) {
            guard width >= ceil(("…" as NSString).size(withAttributes: [.font: font]).width) else { return }
            (text as NSString).draw(in: NSRect(x: x, y: 6 - metrics.detailLine / 2, width: max(0, width), height: metrics.detailLine),
                                   withAttributes: [.font: font, .foregroundColor: Chrome.inkSecondary, .paragraphStyle: paragraph])
        }
        let count = circleCount
        for (index, child) in content.prefix(count).enumerated() {
            let center = NSPoint(x: name != nil ? bounds.width - 5 : CGFloat(5 + index * 10), y: 6)
            drawStatusMark(child.status, at: center, flipped: true)
        }
        if let name { caption(name, x: 0, width: bounds.width - 12, font: metrics.tail) }
        else if content.count > count {
            let x = CGFloat(count > 0 ? count * 10 + 2 : 0)
            caption("+\(content.count - count)", x: x, width: bounds.width - x - 2, font: metrics.clock)
        }
    }
}

final class SidebarSelectionRow: NSTableRowView {
    override var frame: NSRect {
        get { super.frame }
        set { super.frame = superview?.backingAlignedRect(newValue, options: .alignAllEdgesNearest) ?? newValue }
    }
    override func drawSelection(in dirtyRect: NSRect) {}
    override var isSelected: Bool { didSet { subviews.forEach { $0.needsDisplay = true } } }
}

final class SidebarCell: NSTableCellView, NSTextFieldDelegate {
    let nameField = NSTextField()
    let renameError = NSTextField(wrappingLabelWithString: "")
    var beginRename: () -> Void = {}
    var finishRename: (Bool) -> Void = { _ in }
    var renameChanged: () -> Void = {}
    var press: () -> Void = {}

    override func accessibilityPerformPress() -> Bool {
        guard row?.pick != nil else { return false }
        press()
        return true
    }

    override func mouseDown(with event: NSEvent) {
        if case .header = row?.kind, event.clickCount == 2,
           NSRect(x: 5, y: metrics.top, width: max(0, bounds.width - 29), height: metrics.renameLine).contains(convert(event.locationInWindow, from: nil)) {
            beginRename()
        } else { super.mouseDown(with: event) }
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
        if selector == #selector(insertNewline(_:)) { finishRename(true); return true }
        if selector == #selector(cancelOperation(_:)) { finishRename(false); return true }
        return false
    }
    func controlTextDidEndEditing(_ notification: Notification) { finishRename(true) }
    func controlTextDidChange(_ notification: Notification) { renameChanged() }

    var errorHeight: CGFloat {
        guard !renameError.isHidden else { return 0 }
        return ceil((renameError.stringValue as NSString).boundingRect(
            with: NSSize(width: max(1, bounds.width - 29), height: 1000), options: [.usesLineFragmentOrigin],
            attributes: [.font: renameError.font!]).height) + 6
    }
    static let id = NSUserInterfaceItemIdentifier("cell")
    var metrics: SidebarMetrics {
        didSet {
            guard metrics != oldValue else { return }
            children.metrics = metrics
            nameField.font = metrics.section
            renameError.font = metrics.tail
            close.image = NSImage(systemSymbolName: "xmark", accessibilityDescription: nil)?.withSymbolConfiguration(.init(pointSize: metrics.closeGlyph, weight: .regular, scale: .medium))
            addWindow.image = NSImage(systemSymbolName: "plus", accessibilityDescription: nil)?.withSymbolConfiguration(.init(pointSize: metrics.plusGlyph, weight: .regular, scale: .medium))
            clockWidth = (clock as NSString).size(withAttributes: [.font: metrics.clock]).width
            runtimeText = row?.runtime.map(suffixText)
            needsLayout = true
            needsDisplay = true
        }
    }
    private var row: SidebarRow?
    private(set) var clock = ""
    private var clockWidth: CGFloat = 0
    private var trailing: CGFloat { 18 }
    var clockRect: NSRect {
        guard row != nil else { return .zero }
        return NSRect(x: bounds.width - trailing - clockWidth, y: metrics.top + metrics.detailBaseline, width: clockWidth, height: metrics.clock.boundingRectForFont.height)
    }
    #if KIDO_VISUAL
    private(set) var visualClockDirtyRect = NSRect.zero
    #endif
    var terminalDark = false
    private var second = ""
    private var pending = false
    private var closable: Bool { row?.target != nil || row?.closing != nil }
    private(set) var runtimeText: NSAttributedString?
    let close: IconButton
    let children: SidebarChildren
    private var hovered = false
    override func mouseEntered(with event: NSEvent) { hovered = close.frame.contains(convert(event.locationInWindow, from: nil)); updateClose() }
    override func mouseExited(with event: NSEvent) { hovered = false; updateClose() }
    private func updateClose() { close.isHidden = !hovered || !closable || pending; needsDisplay = true }
    let addWindow: IconButton
    override var isFlipped: Bool { true }

    init(_ metrics: SidebarMetrics) {
        self.metrics = metrics
        children = SidebarChildren(metrics)
        close = IconButton("xmark", "Close pane", size: metrics.closeGlyph, hoverStyle: .close)
        addWindow = IconButton("plus", "New window", size: metrics.plusGlyph, hoverStyle: .iconOnly)
        super.init(frame: .zero)
        identifier = Self.id
        autoresizingMask = [.width, .height]
        focusRingType = .none
        addSubview(addWindow)
        addSubview(close)
        addSubview(children)
        nameField.cell = SessionNameCell(textCell: "")
        nameField.isEditable = true
        nameField.isSelectable = true
        nameField.font = metrics.section
        nameField.textColor = Chrome.ink
        nameField.isBezeled = true
        nameField.bezelStyle = .roundedBezel
        nameField.focusRingType = .none
        nameField.drawsBackground = false
        nameField.delegate = self
        nameField.setAccessibilityLabel("Session name")
        nameField.isHidden = true
        renameError.font = metrics.tail
        renameError.textColor = Chrome.errorText
        renameError.setAccessibilityRole(.group)
        renameError.setAccessibilitySubrole(.init(rawValue: "AXApplicationAlert"))
        renameError.isHidden = true
        addSubview(nameField)
        addSubview(renameError)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    func configure(_ row: SidebarRow, now: Int, closing: Bool = false) {
        self.row = row
        pending = closing
        children.content = row.hidden
        children.isHidden = row.hidden.isEmpty
        let folded = row.hidden.isEmpty ? "" : "\(row.hidden.count) folded children"
        second = secondLine(row.second, status: row.status)
        updateClose()
        close.setAccessibilityLabel(row.target != nil ? "Close pane: " + row.title : row.title)
        close.toolTip = row.target != nil ? "Close pane" : nil
        close.setAccessibilityCustomActions(row.target != nil ? [] : [NSAccessibilityCustomAction(name: "Close") { [weak self] in self?.close.invoke(); return true }])
        addWindow.isHidden = { if case .header = row.kind { return false }; return true }()
        addWindow.toolTip = nil
        addWindow.setAccessibilityLabel("New window in " + row.title)
        setAccessibilityElement(row.kind != .divider && row.kind != .gap)
        setAccessibilityRole(row.pick == nil ? .staticText : .button)
        toolTip = row.runtime?.failure
        runtimeText = row.runtime.map(suffixText)
        setAccessibilityLabel([row.title, row.runtime.map { "runtime " + $0.name }, second, folded, row.indicatorDescription].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ", "))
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
        let leading = metrics.leading(row)
        let dirtyRect = oldWidth == clockWidth
            ? clockRect
            : NSRect(x: leading, y: metrics.top, width: max(0, bounds.width - 12 - leading), height: metrics.titleLine)
        #if KIDO_VISUAL
        visualClockDirtyRect = dirtyRect
        #endif
        setNeedsDisplay(dirtyRect)
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        if closable {
            addTrackingArea(NSTrackingArea(rect: close.frame, options: [.mouseEnteredAndExited, .activeAlways], owner: self))
        }
    }

    override func layout() {
        super.layout()
        close.frame = NSRect(x: bounds.width - 11 - metrics.closeSlot / 2, y: metrics.top + (metrics.titleLine - metrics.closeSlot) / 2 - 0.5, width: metrics.closeSlot, height: metrics.closeSlot)
        if let row {
            let width = children.fittingWidth(max(0, bounds.width - metrics.leading(row) - 6))
            children.isHidden = children.content.isEmpty || width == 0
            children.frame = NSRect(x: bounds.width - 6 - width, y: metrics.tailY, width: width, height: 12)
        }
        addWindow.frame = NSRect(x: bounds.width - 22, y: 0, width: 22, height: metrics.headerHeight + 2)
        nameField.frame = NSRect(x: 3, y: metrics.top, width: max(0, bounds.width - 27), height: metrics.renameLine)
        renameError.frame = NSRect(x: 5, y: metrics.headerHeight + 0.5, width: max(0, bounds.width - 29), height: max(1, errorHeight - 6))
        updateTrackingAreas()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let row else { return }
        effectiveAppearance.performAsCurrentDrawingAppearance {
            NSGraphicsContext.saveGraphicsState()
            defer { NSGraphicsContext.restoreGraphicsState() }
            NSBezierPath(rect: bounds).addClip()
            let selected = row.clickTarget != nil && (superview as? NSTableRowView)?.isSelected == true
                && (enclosingScrollView?.documentView as? Table)?.keyboardSelection == true
                && window?.firstResponder === enclosingScrollView?.documentView
            let rowFill = NSBezierPath(roundedRect: NSRect(x: CGFloat(row.indent) * metrics.indent, y: 0,
                                                         width: bounds.width - CGFloat(row.indent) * metrics.indent, height: bounds.height),
                                       xRadius: metrics.radius, yRadius: metrics.radius)
            if let block = row.block {
                let top: CGFloat = block == .last || block == .middle ? -metrics.radius : 0
                let bottom: CGFloat = block == .first || block == .middle ? metrics.radius : 0
                let slice = NSBezierPath(roundedRect: NSRect(x: 0, y: top, width: bounds.width, height: bounds.height - top + bottom), xRadius: metrics.radius, yRadius: metrics.radius)
                slice.addClip()
                NSGraphicsContext.saveGraphicsState()
                if row.focused || selected {
                    let outside = NSBezierPath(rect: bounds)
                    outside.append(rowFill)
                    outside.windingRule = .evenOdd
                    outside.addClip()
                }
                Chrome.windowSelection.setFill()
                bounds.fill()
                NSGraphicsContext.restoreGraphicsState()
            }
            if case .divider = row.kind {
                Chrome.sidebarDivider.setFill()
                NSRect(x: 5, y: 4, width: max(0, bounds.width - 10), height: 1).fill()
                return
            }
            let pane: Bool = switch row.kind { case .pane, .program: true; default: false }
            let leading: CGFloat = pane ? metrics.leading(row) : 5
            if row.focused || selected {
                Chrome.rowSelection.setFill()
                rowFill.fill()
            }
            if case .gap = row.kind { return }
            let header = { if case .header = row.kind { return true }; return false }()
            let y = metrics.top
            let line = header ? metrics.renameLine : metrics.titleLine
            let dotX = bounds.width - 11
            let end = header ? addWindow.frame.minX : bounds.width - (clock.isEmpty ? 23 : trailing + clockWidth + 6)
            let paragraph = NSMutableParagraphStyle()
            paragraph.lineBreakMode = .byTruncatingTail
            let context = NSGraphicsContext.current?.cgContext
            let dim: CGFloat = pending ? 0.5 : 1
            context?.setAlpha(dim)
            var titleRect = NSRect(x: leading, y: y, width: max(0, end - leading), height: line)
            let titleFont = header ? metrics.section : (row.focused || selected) ? metrics.selected : metrics.regular
            var suffix = NSRect.zero
            if let text = runtimeText, !header {
                // The title gives way first; the suffix is cut only when the row has no room for it alone.
                let natural = 16 + ceil(text.size().width)
                let titleNatural = ceil((row.title as NSString).size(withAttributes: [.font: titleFont]).width)
                let width = min(natural, titleRect.width)
                titleRect.size.width = max(0, min(titleNatural, titleRect.width - width))
                suffix = NSRect(x: titleRect.maxX, y: y, width: width, height: line)
            }
            if titleRect.width >= ceil(("…" as NSString).size(withAttributes: [.font: titleFont]).width),
               dirtyRect.intersects(titleRect), !header || nameField.isHidden {
                (row.title as NSString).draw(in: titleRect,
                                       withAttributes: [.font: titleFont,
                                                        .foregroundColor: header || row.quietShell ? Chrome.inkSecondary : Chrome.ink,
                                                        .paragraphStyle: paragraph])
            }
            if let mark = row.runtime, let text = runtimeText, !header, suffix.width > 6 {
                Chrome.drawRuntimeSwatch(mark, at: NSPoint(x: suffix.minX + 9, y: y + line / 2), dark: terminalDark)
                text.draw(in: NSRect(x: suffix.minX + 16, y: y + metrics.detailBaseline, width: max(0, suffix.width - 16), height: line))
            }
            let tailEnd = children.isHidden ? bounds.width - 5 : children.frame.minX - 6
            let tailRect = NSRect(x: leading, y: metrics.tailY, width: max(0, tailEnd - leading), height: metrics.detailLine)
            if tailRect.width >= metrics.detail + 5, dirtyRect.intersects(tailRect) {
                (second as NSString).draw(in: tailRect,
                                          withAttributes: [.font: metrics.tail, .foregroundColor: Chrome.inkSecondary, .paragraphStyle: paragraph])
            }
            context?.setAlpha(1)
            (clock as NSString).draw(at: clockRect.origin,
                                     withAttributes: [.font: metrics.clock, .foregroundColor: Chrome.inkSecondary])
            if pane && close.isHidden {
                context?.setAlpha(dim)
                drawStatusMark(row.status, at: NSPoint(x: dotX, y: y + line / 2), flipped: true)
            }
        }
    }
}

extension SidebarRow.Status {
    var recordWord: String {
        switch self {
        case .running: "working"
        case .waiting: "needs your input"
        case .error, .endedFailed: "error"
        case .done, .endedClean: "done"
        case .quiet: "idle"
        }
    }
}

extension SidebarCell {
    fileprivate func secondLine(_ line: SidebarRow.SecondLine, status: SidebarRow.Status) -> String {
        let text: String = switch line {
        case .none: ""
        case .activity(let text): text
        case .record(let msg): msg.flatMap { $0.isEmpty ? nil : $0 } ?? status.recordWord
        }
        return text.split(whereSeparator: \.isNewline).joined(separator: " ")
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

final class SessionNameCell: NSTextFieldCell {
    override func drawingRect(forBounds rect: NSRect) -> NSRect { rect }
    override func titleRect(forBounds rect: NSRect) -> NSRect { drawingRect(forBounds: rect) }
    override func draw(withFrame rect: NSRect, in view: NSView) {
        view.effectiveAppearance.performAsCurrentDrawingAppearance {
            let edge = NSBezierPath(roundedRect: rect.insetBy(dx: 0.75, dy: 0.75), xRadius: 3, yRadius: 3)
            Chrome.renameEdge.setStroke()
            edge.lineWidth = 3
            edge.stroke()
            Chrome.hairline.setStroke()
            edge.lineWidth = 0.5
            edge.stroke()
        }
        drawInterior(withFrame: rect, in: view)
    }
}
