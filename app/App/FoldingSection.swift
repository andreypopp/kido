import AppKit

/// What the sidebar does with each of its footer sections.
@MainActor protocol SidebarFooter: NSView {
    var height: CGFloat { get }
    var line: NSColor { get set }
    var metrics: SidebarMetrics { get set }
    var changed: () -> Void { get set }
    var selected: () -> Void { get set }
    var previous: () -> Void { get set }
    var next: () -> Void { get set }
    var leave: () -> Void { get set }
    func deselect()
    func focusHeader()
    func focusLast()
}

/// A footer section of the sidebar: a header that folds and one row for each key.
class FoldingSection<Key: Equatable>: NSView, SidebarFooter {
    enum Selection: Equatable {
        case header
        case row(Key)
    }

    var keys: [Key] { [] }
    // Lines between the header and the rows.
    var extraLines: Int { 0 }
    var selection: Selection? {
        didSet {
            if selection != oldValue { needsDisplay = true }
        }
    }
    var collapsed: Bool {
        didSet {
            guard collapsed != oldValue else { return }
            UserDefaults.standard.set(collapsed, forKey: defaultsKey)
            if collapsed, selection != nil { selection = .header }
            rebuild()
        }
    }
    var changed: () -> Void = {}
    var selected: () -> Void = {}
    var previous: () -> Void = {}
    var next: () -> Void = {}
    var leave: () -> Void = {}
    var hover: Int? {
        didSet {
            if hover != oldValue { needsDisplay = true }
        }
    }
    var metrics: SidebarMetrics {
        didSet {
            if metrics != oldValue { metricsChanged() }
        }
    }
    var line = Chrome.defaultTheme.line { didSet { needsDisplay = true } }
    private let title: String
    private let defaultsKey: String
    private var renderedHeight: CGFloat = 0
    let paragraph: NSParagraphStyle = {
        let style = NSMutableParagraphStyle()
        style.lineBreakMode = .byTruncatingTail
        return style
    }()

    init(metrics: SidebarMetrics, title: String, defaultsKey: String) {
        self.metrics = metrics
        self.title = title
        self.defaultsKey = defaultsKey
        collapsed = UserDefaults.standard.bool(forKey: defaultsKey)
        super.init(frame: .zero)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { Sidebar.allowsFirstResponder(self, in: window) }
    #if KIDO_VISUAL
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    #endif

    private var separator: CGFloat { metrics.locationLine }
    var headerRect: NSRect { NSRect(x: metrics.inset, y: separator, width: bounds.width - 2 * metrics.inset, height: metrics.footerHeader) }
    var height: CGFloat {
        keys.isEmpty && extraLines == 0 ? 0 : headerRect.maxY + (collapsed ? 0 : CGFloat(keys.count + extraLines) * metrics.footerRow)
    }
    var rowsTop: CGFloat { headerRect.maxY + CGFloat(extraLines) * metrics.footerRow }

    func rowRect(_ index: Int) -> NSRect {
        NSRect(x: metrics.inset, y: rowsTop + CGFloat(index) * metrics.footerRow, width: bounds.width - 2 * metrics.inset, height: metrics.footerRow)
    }

    func rowIndex(at point: NSPoint) -> Int? {
        collapsed ? nil : keys.indices.first { rowRect($0).contains(point) }
    }

    var selectedKey: Key? {
        guard case .row(let key) = selection, keys.contains(key) else { return nil }
        return key
    }

    func keysChanged() {
        if case .row(let key) = selection, !keys.contains(key) {
            selection = window?.firstResponder === self ? .header : nil
        }
        rebuild()
    }

    func rebuild() {
        needsDisplay = true
        needsLayout = true
        if height != renderedHeight {
            renderedHeight = height
            changed()
        }
    }

    func metricsChanged() {
        hover = nil
        rebuild()
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        for area in trackingAreas { removeTrackingArea(area) }
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.activeInKeyWindow, .inVisibleRect, .mouseMoved, .mouseEnteredAndExited], owner: self))
    }

    override func resignFirstResponder() -> Bool {
        selection = nil
        return super.resignFirstResponder()
    }

    /// Return, or Space when `space`, on a row.
    func activate(_ key: Key, space: Bool) {}

    func clicked(_ index: Int, at point: NSPoint, event: NSEvent) {}

    override func mouseDown(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        let focused = window?.firstResponder === self
        if point.y < headerRect.maxY {
            if focused { selected(); selection = .header }
            collapsed.toggle()
            return
        }
        guard let index = rowIndex(at: point) else { return }
        if focused {
            selected()
            selection = .row(keys[index])
        }
        clicked(index, at: point, event: event)
    }

    override func keyDown(with event: NSEvent) {
        guard event.modifierFlags.intersection([.command, .control, .option, .shift]).isEmpty else { return super.keyDown(with: event) }
        let code = Int(event.keyCode)
        let character = event.charactersIgnoringModifiers ?? ""
        switch code {
        case 53:
            selection = nil
            leave()
        case 124:
            if selection == .header { collapsed = false }
        case 123:
            if selection == .header { collapsed = true } else { selection = .header }
        case 36, 76, 49:
            if selection == .header {
                collapsed.toggle()
            } else if let key = selectedKey {
                activate(key, space: code == 49)
            }
        default:
            if code == 125 || character == "j" { step(1) }
            else if code == 126 || character == "k" { step(-1) }
            else { super.keyDown(with: event) }
        }
    }

    func deselect() { selection = nil }

    func focusHeader() {
        selection = .header
        window?.makeFirstResponder(self)
    }

    func focusLast() {
        selection = collapsed ? .header : keys.last.map { .row($0) } ?? .header
        window?.makeFirstResponder(self)
    }

    private func step(_ delta: Int) {
        if selection == .header {
            if delta < 0 {
                previous()
            } else if !collapsed, let first = keys.first {
                selection = .row(first)
            } else { next() }
        } else if let key = selectedKey, let index = keys.firstIndex(of: key) {
            if index == 0 && delta < 0 { selection = .header }
            else if keys.indices.contains(index + delta) { selection = .row(keys[index + delta]) }
            else if delta > 0 { next() }
        }
    }

    func text(_ value: String, rect: NSRect, font: NSFont, color: NSColor) {
        (value as NSString).draw(in: rect, withAttributes: [.font: font, .foregroundColor: color, .paragraphStyle: paragraph])
    }

    /// The header's right part, right of `label`.
    func drawSummary(after label: NSRect, right: CGFloat) {}
    func drawExtraLines() {}
    func drawRow(_ index: Int, in rect: NSRect) {}

    override func draw(_ dirtyRect: NSRect) {
        guard height > 0 else { return }
        line.setFill()
        NSRect(x: 0, y: 0, width: bounds.width, height: separator).fill()
        if selection == .header {
            Chrome.rowSelection.setFill()
            NSBezierPath(roundedRect: headerRect, xRadius: metrics.radius, yRadius: metrics.radius).fill()
        }
        let labelWidth = ceil((title as NSString).size(withAttributes: [.font: metrics.section]).width)
        let label = NSRect(x: 14.5, y: metrics.inset, width: labelWidth, height: metrics.detail + 5)
        text(title, rect: label, font: metrics.section, color: Chrome.inkSecondary)
        drawSummary(after: label, right: bounds.maxX - 28)
        let configuration = NSImage.SymbolConfiguration(pointSize: metrics.plusGlyph, weight: .semibold).applying(.init(hierarchicalColor: Chrome.inkSecondary))
        if let chevron = NSImage(systemSymbolName: collapsed ? "chevron.right" : "chevron.down", accessibilityDescription: nil)?.withSymbolConfiguration(configuration) {
            let center = NSPoint(x: bounds.width - metrics.markInset - chevron.size.width / 2, y: headerRect.midY)
            chevron.draw(in: NSRect(x: center.x - chevron.size.width / 2, y: center.y - chevron.size.height / 2, width: chevron.size.width, height: chevron.size.height), from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
        }
        guard !collapsed else { return }
        drawExtraLines()
        for (index, key) in keys.enumerated() {
            let rect = rowRect(index)
            let selected = selection == .row(key)
            if selected || hover == index {
                (selected ? Chrome.rowSelection : Chrome.rowHover).setFill()
                NSBezierPath(roundedRect: rect, xRadius: metrics.radius, yRadius: metrics.radius).fill()
            }
            drawRow(index, in: rect)
        }
    }
}
