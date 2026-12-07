import AppKit
import SidebarFeed

final class LocationCell: NSTableCellView {
    private final class Button: ActionButton {
        override var acceptsFirstResponder: Bool { false }
    }
    enum Content: Equatable { case connected(LocationHeader), recent(RecentLocation) }
    static let id = NSUserInterfaceItemIdentifier("location")
    var action: (LocationAction) -> Void = { _ in }
    var contextMenu: (Content) -> NSMenu? = { _ in nil }
    var metrics: SidebarMetrics { didSet { if metrics != oldValue { update(); needsLayout = true } } }
    var gap: CGFloat = 0 { didSet { needsLayout = true } }
    var firstRecent = false { didSet { needsDisplay = true } }
    private var content: Content?
    private let cloud = NSImageView()
    private let name = NSTextField(labelWithString: "")
    private let reason = NSTextField(labelWithString: "")
    private let spinner = NSProgressIndicator()
    private let control = Button()
    private var hovered = false
    override var isFlipped: Bool { true }
    init(_ metrics: SidebarMetrics) {
        self.metrics = metrics
        super.init(frame: .zero)
        identifier = Self.id
        for label in [name, reason] { label.lineBreakMode = .byTruncatingTail; label.maximumNumberOfLines = 1 }
        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.isDisplayedWhenStopped = false
        for view in [cloud, name, reason, spinner, control] { addSubview(view) }
        control.invoke = { [weak self] in self?.press() }
        setAccessibilityElement(true)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
    func configure(_ content: Content) { self.content = content; update(); needsLayout = true; needsDisplay = true }
    private func update() {
        guard let content else { return }
        name.font = metrics.section
        name.textColor = Chrome.inkSecondary
        reason.font = metrics.tail
        reason.textColor = Chrome.errorText
        reason.stringValue = ""
        cloud.image = NSImage(systemSymbolName: "cloud", accessibilityDescription: nil)?.withSymbolConfiguration(.init(pointSize: metrics.locationCloud, weight: .regular))
        cloud.contentTintColor = Chrome.inkSecondary
        control.contentTintColor = Chrome.inkSecondary
        control.font = metrics.tail
        control.image = nil
        control.title = ""
        control.isHidden = true
        spinner.stopAnimation(nil)
        spinner.isHidden = true
        var symbol: String?
        switch content {
        case .connected(let header):
            name.stringValue = header.name
            switch header.state {
            case .ready: symbol = "plus"; control.isHidden = !hovered; control.setAccessibilityLabel("New Session")
            case .recovering: spinner.isHidden = false; spinner.startAnimation(nil)
            case .needsUser(let text): reason.stringValue = text; symbol = "arrow.clockwise"; control.isHidden = false; control.setAccessibilityLabel("Reconnect")
            }
            setAccessibilityRole(.group)
        case .recent(let recent):
            name.stringValue = recent.name
            switch recent.state {
            case .idle: control.title = "Connect"; control.isHidden = !hovered; control.setAccessibilityLabel("Connect")
            case .connecting: spinner.isHidden = false; spinner.startAnimation(nil)
            case .failed(let text): reason.stringValue = text; symbol = "arrow.clockwise"; control.isHidden = false; control.setAccessibilityLabel("Reconnect")
            }
            setAccessibilityRole(.button)
        }
        if let symbol { control.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)?.withSymbolConfiguration(.init(pointSize: metrics.sessionPlusGlyph, weight: .semibold)) }
        control.imagePosition = symbol == nil ? .noImage : .imageOnly
        control.toolTip = control.accessibilityLabel()
        reason.isHidden = reason.stringValue.isEmpty
        toolTip = [name.stringValue, reason.stringValue].filter { !$0.isEmpty }.joined(separator: "\n")
        setAccessibilityLabel(toolTip)
    }
    override func layout() {
        super.layout()
        let center = gap + metrics.locationHeight / 2
        let right = bounds.width - metrics.locationInset
        let width = control.title.isEmpty ? metrics.locationControl.width : metrics.locationConnectWidth
        control.frame = NSRect(x: right - width + metrics.sessionControlOverhang, y: center - metrics.locationControl.height / 2, width: width, height: metrics.locationControl.height)
        spinner.frame = NSRect(x: right - metrics.sessionSpinner, y: center - metrics.sessionSpinner / 2, width: metrics.sessionSpinner, height: metrics.sessionSpinner)
        cloud.frame = NSRect(x: metrics.locationInset, y: center - metrics.locationCloud / 2, width: metrics.locationCloud, height: metrics.locationCloud)
        let end = !control.isHidden ? control.frame.minX - metrics.sessionControlGap : !spinner.isHidden ? spinner.frame.minX - metrics.sessionControlGap : right
        name.frame = NSRect(x: metrics.locationNameX, y: 0, width: max(0, end - metrics.locationNameX), height: metrics.locationHeight)
        name.frame.origin.y = metrics.capitalBaseline(metrics.section, center: center) - name.firstBaselineOffsetFromTop
        reason.frame = NSRect(x: metrics.locationNameX, y: gap + metrics.locationHeight, width: max(0, right - metrics.locationNameX), height: metrics.detailLine)
        if trackingAreas.first?.rect != contentRect { updateTrackingAreas() }
    }
    override func draw(_ dirtyRect: NSRect) {
        guard let content else { return }
        Chrome.hairline.setFill()
        switch content {
        case .connected:
            NSRect(x: 0, y: bounds.height - metrics.locationLineGap - metrics.locationLine, width: bounds.width, height: metrics.locationLine).fill()
        case .recent:
            if firstRecent { NSRect(x: 0, y: gap - metrics.locationLineGap - metrics.locationLine, width: bounds.width, height: metrics.locationLine).fill() }
            if hovered {
                Chrome.sessionMenuHover.setFill()
                NSBezierPath(roundedRect: NSRect(x: metrics.locationHoverInset, y: gap, width: max(0, bounds.width - 2 * metrics.locationHoverInset), height: bounds.height - gap), xRadius: metrics.radius, yRadius: metrics.radius).fill()
            }
        }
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
        let bottom: CGFloat = if case .connected? = content { metrics.locationLine + metrics.locationLineGap } else { 0 }
        return NSRect(x: 0, y: gap, width: bounds.width, height: max(0, bounds.height - gap - bottom))
    }
    override func updateTrackingAreas() {
        for area in trackingAreas { removeTrackingArea(area) }
        super.updateTrackingAreas()
        addTrackingArea(NSTrackingArea(rect: contentRect, options: [.mouseEnteredAndExited, .activeAlways], owner: self))
    }
    override func mouseEntered(with event: NSEvent) { hovered = contentRect.contains(convert(event.locationInWindow, from: nil)); update(); needsLayout = true; needsDisplay = true }
    override func mouseExited(with event: NSEvent) { hovered = false; update(); needsLayout = true; needsDisplay = true }
    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let hit = super.hitTest(point) else { return nil }
        let local = convert(point, from: superview)
        guard contentRect.contains(local) else { return nil }
        return hit === control || hit.isDescendant(of: control) ? hit : self
    }
    func handleMouseDown(_ event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        guard contentRect.contains(point) else { return }
        if event.modifierFlags.contains(.control) { if let menu = menu(for: event) { NSMenu.popUpContextMenu(menu, with: event, for: self) }; return }
        if !control.isHidden, control.frame.contains(point) { control.mouseDown(with: event) }
        else if case .recent? = content { press() }
    }
    override func mouseDown(with event: NSEvent) { handleMouseDown(event) }
    override func menu(for event: NSEvent) -> NSMenu? { content.flatMap(contextMenu) }
    override func accessibilityPerformPress() -> Bool { guard case .recent? = content else { return false }; press(); return true }
}
