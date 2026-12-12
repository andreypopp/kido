import AppKit
import SidebarFeed

final class LocationCell: NSTableCellView {
    enum Content: Equatable { case connected(LocationHeader), recent(RecentLocation) }
    static let id = NSUserInterfaceItemIdentifier("location")
    var action: (LocationAction) -> Void = { _ in }
    var contextMenu: (Content) -> NSMenu? = { _ in nil }
    var metrics: SidebarMetrics { didSet { if metrics != oldValue { update(); needsLayout = true } } }
    var theme = Chrome.defaultTheme { didSet { guard theme != oldValue else { return }; updateColors(); needsDisplay = true } }
    var gap: CGFloat = 0 { didSet { needsLayout = true } }
    var hasSeparator = false { didSet { needsDisplay = true; needsLayout = true } }
    private var content: Content?
    private let name = NSTextField(labelWithString: "")
    private let status = NSTextField(labelWithString: "")
    private let reason = NSTextField(labelWithString: "")
    private let working = WorkingDots()
    private let control = SidebarTextButton()
    private let close = SidebarCell.CloseButton()
    private var hovered = false
    override var isFlipped: Bool { true }
    init(_ metrics: SidebarMetrics) {
        self.metrics = metrics
        super.init(frame: .zero)
        identifier = Self.id
        for label in [name, status, reason] { label.lineBreakMode = .byTruncatingTail; label.maximumNumberOfLines = 1 }
        for view in [name, status, reason, working, control, close] { addSubview(view) }
        control.invoke = { [weak self] in self?.press() }
        close.setAccessibilityLabel("Remove from Recent")
        close.invoke = { [weak self] in
            guard let self, case .recent(let recent) = content, recent.state == .idle else { return }
            action(.removeRecent(recent.host))
        }
        setAccessibilityElement(true)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
    func configure(_ content: Content) { self.content = content; update(); needsLayout = true; needsDisplay = true }
    private func update() {
        guard let content else { return }
        name.font = metrics.code
        status.font = metrics.code
        status.stringValue = ""
        reason.font = metrics.actionFont
        reason.stringValue = ""
        control.font = metrics.code
        control.title = "+"
        control.imagePosition = .noImage
        control.isHidden = true
        close.isHidden = true
        working.isHidden = true
        switch content {
        case .connected(let header):
            name.stringValue = header.name
            switch header.state {
            case .ready: control.isHidden = false; control.setAccessibilityLabel("New Session")
            case .recovering: working.isHidden = false; status.stringValue = "reconnecting"
            case .needsUser(let text): reason.stringValue = text; control.title = "Reconnect"; control.isHidden = false; control.setAccessibilityLabel("Reconnect")
            }
            setAccessibilityRole(.group)
        case .recent(let recent):
            name.stringValue = recent.name
            switch recent.state {
            case .idle: break
            case .connecting: working.isHidden = false; status.stringValue = "connecting"
            case .failed(let text): reason.stringValue = text; control.title = "Reconnect"; control.isHidden = false; control.setAccessibilityLabel("Reconnect")
            }
            setAccessibilityRole(.button)
        }
        status.isHidden = status.stringValue.isEmpty
        reason.isHidden = reason.stringValue.isEmpty
        let reconnect = !reason.isHidden
        control.font = reconnect ? metrics.actionFont : metrics.code
        control.verticalAlignment = reconnect ? .capitalBaseline : .inkCenter
        control.ink = reconnect ? .reconnect : .faint
        control.alignment = reconnect ? .left : .right
        control.toolTip = control.accessibilityLabel()
        toolTip = [name.stringValue, reason.stringValue].filter { !$0.isEmpty }.joined(separator: "\n")
        setAccessibilityLabel(toolTip)
        updateColors()
    }
    private func updateColors() {
        name.textColor = theme.faint
        status.textColor = theme.faint
        reason.textColor = theme.error
        close.ink = theme.ink
        working.color = theme.faint
        control.theme = theme
        updateHover()
    }
    private func updateHover() {
        guard case .recent(let recent) = content, recent.state == .idle else { return }
        name.textColor = hovered ? theme.ink : theme.faint
        close.isHidden = !hovered
    }
    override func layout() {
        super.layout()
        let center = gap + metrics.locationHeight / 2
        let right = bounds.width - metrics.markInset
        let reconnectWidth = ceil((control.title as NSString).size(withAttributes: [.font: metrics.actionFont]).width)
        control.frame = NSRect(x: right - metrics.locationControl.width, y: center - metrics.locationControl.height / 2, width: metrics.locationControl.width, height: metrics.locationControl.height)
        close.frame = control.frame
        working.frame = NSRect(x: right - metrics.markWidth(.working), y: center - metrics.locationControl.height / 2, width: metrics.markWidth(.working), height: metrics.locationControl.height)
        let reservesClose: Bool = if case .recent(let recent) = content { recent.state == .idle } else { false }
        let end = reservesClose || reason.isHidden && !control.isHidden ? control.frame.minX - metrics.sessionControlGap : !working.isHidden ? working.frame.minX - metrics.sessionControlGap : right
        let statusWidth = status.isHidden ? 0 : ceil(status.cell?.cellSize.width ?? 0)
        name.frame = NSRect(x: metrics.locationInset, y: 0, width: min(ceil(name.cell?.cellSize.width ?? 0), max(0, end - metrics.locationInset - (statusWidth > 0 ? statusWidth + metrics.sessionControlGap : 0))), height: metrics.locationHeight)
        name.frame.origin.y = metrics.capitalBaseline(metrics.code, center: center) - name.firstBaselineOffsetFromTop
        status.frame = NSRect(x: name.frame.maxX + metrics.sessionControlGap, y: name.frame.minY, width: min(statusWidth, max(0, end - name.frame.maxX - metrics.sessionControlGap)), height: metrics.locationHeight)
        reason.frame = NSRect(x: metrics.locationInset, y: gap + metrics.locationHeight, width: min(ceil(reason.cell?.cellSize.width ?? 0), max(0, right - metrics.locationInset - reconnectWidth - metrics.reasonGap)), height: metrics.actionLine)
        if !reason.isHidden { control.frame = NSRect(x: reason.frame.maxX + metrics.reasonGap, y: reason.frame.minY, width: reconnectWidth, height: metrics.actionLine) }
        if trackingAreas.first?.rect != contentRect { updateTrackingAreas() }
    }
    override func draw(_ dirtyRect: NSRect) {
        guard hasSeparator else { return }
        theme.line.setFill()
        NSRect(x: 0, y: gap, width: bounds.width, height: metrics.locationLine).fill()
    }
    private func press() {
        switch content {
        case .connected(let header):
            switch header.state { case .ready: action(.create(header.connection)); case .needsUser: action(.reconnect(header.connection)); case .recovering: break }
        case .recent(let recent): if recent.state != .connecting { action(.connect(recent.host)) }
        case nil: break
        }
    }
    private var contentRect: NSRect {
        let line: CGFloat = hasSeparator ? metrics.locationLine : 0
        return NSRect(x: 0, y: gap + line, width: bounds.width, height: max(0, bounds.height - gap - line))
    }
    override func updateTrackingAreas() {
        for area in trackingAreas { removeTrackingArea(area) }
        super.updateTrackingAreas()
        addTrackingArea(NSTrackingArea(rect: contentRect, options: [.mouseEnteredAndExited, .activeAlways], owner: self))
    }
    override func mouseEntered(with event: NSEvent) { hovered = contentRect.contains(convert(event.locationInWindow, from: nil)); updateHover() }
    override func mouseExited(with event: NSEvent) { hovered = false; updateHover() }
    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let hit = super.hitTest(point) else { return nil }
        guard contentRect.contains(convert(point, from: superview)) else { return nil }
        return [control, close].contains { hit === $0 || hit.isDescendant(of: $0) } ? hit : self
    }
    func handleMouseDown(_ event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        guard contentRect.contains(point) else { return }
        if event.modifierFlags.contains(.control) { if let menu = menu(for: event) { NSMenu.popUpContextMenu(menu, with: event, for: self) }; return }
        if let button = [control, close].first(where: { !$0.isHidden && $0.frame.contains(point) }) { button.mouseDown(with: event) }
        else if case .recent? = content { press() }
    }
    override func mouseDown(with event: NSEvent) { handleMouseDown(event) }
    override func menu(for event: NSEvent) -> NSMenu? { content.flatMap(contextMenu) }
    override func accessibilityPerformPress() -> Bool { guard case .recent? = content else { return false }; press(); return true }
}
