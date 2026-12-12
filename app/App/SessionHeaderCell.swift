import AppKit
import SidebarFeed

final class SessionHeaderCell: NSTableCellView {
    private final class Button: ActionButton {
        override var acceptsFirstResponder: Bool { false }
        override func mouseEntered(with event: NSEvent) { contentTintColor = Chrome.ink }
        override func mouseExited(with event: NSEvent) { contentTintColor = Chrome.inkSecondary }
        override func updateTrackingAreas() {
            for area in trackingAreas { removeTrackingArea(area) }
            super.updateTrackingAreas()
            addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
        }
    }
    static let id = NSUserInterfaceItemIdentifier("session-header")
    var action: (SessionMenuRow.Target, SessionAction) -> Void = { _, _ in }
    var fold: (SessionMenuRow.Target) -> Void = { _ in }
    var contextMenu: (SessionMenuRow.Target) -> NSMenu? = { _ in nil }
    var metrics: SidebarMetrics { didSet { if metrics != oldValue { configureSymbols(); update(); needsLayout = true } } }
    var gap: CGFloat = 0 { didSet { needsLayout = true } }
    var theme = Chrome.defaultTheme {
        didSet {
            guard theme != oldValue else { return }
            children.theme = theme
            if let header { children.alphaValue = header.availability == .ready ? 1 : theme.outageAlpha }
        }
    }
    private var header: SessionHeader?
    private let name = NSTextField(labelWithString: "")
    private let identity = NSTextField(labelWithString: "")
    private let reason = NSTextField(labelWithString: "")
    private let mark = NSImageView()
    private let spinner = NSProgressIndicator()
    private let create = Button()
    private let open = Button()
    private let reconnect = Button()
    private let children: SidebarChildren
    private var hovered = false
    override var isFlipped: Bool { true }

    init(_ metrics: SidebarMetrics) {
        self.metrics = metrics
        children = SidebarChildren(metrics)
        super.init(frame: .zero)
        identifier = Self.id
        for label in [name, identity, reason] {
            label.lineBreakMode = .byTruncatingTail
            label.maximumNumberOfLines = 1
            label.isSelectable = false
            label.isEditable = false
        }
        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.isDisplayedWhenStopped = false
        for view in [name, identity, reason, mark, spinner, create, open, reconnect, children] { addSubview(view) }
        for button in [create, open, reconnect] { button.imagePosition = .imageOnly }
        create.setAccessibilityLabel("New Window")
        open.setAccessibilityLabel("Open in New Window")
        reconnect.setAccessibilityLabel("Reconnect")
        create.invoke = { [weak self] in
            guard let self, let header else { return }
            action(header.target, NSApp.currentEvent?.modifierFlags.contains(.option) == true ? .newAgent : .newWindow)
        }
        open.invoke = { [weak self] in
            guard let self, let header else { return }
            action(header.target, .openWindow)
        }
        reconnect.invoke = { [weak self] in
            guard let self, let header else { return }
            action(header.target, .reconnect)
        }
        configureSymbols()
        setAccessibilityElement(true)
        setAccessibilityRole(.disclosureTriangle)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    func configure(_ header: SessionHeader) {
        self.header = header
        update()
        needsLayout = true
    }

    private func update() {
        guard let header else { return }
        let available = header.availability == .ready
        name.stringValue = header.name
        name.textColor = Chrome.sessionName(selected: header.presence == .selected, available: available)
        name.font = switch header.place { case .local: metrics.sessionLocalFont; case .remote: metrics.sessionRemoteFont }
        identity.stringValue = switch header.place { case .local: ""; case .remote(let label): label }
        identity.font = metrics.sessionIdentityFont
        identity.textColor = Chrome.inkSecondary
        identity.isHidden = identity.stringValue.isEmpty
        reason.font = metrics.tail
        reason.textColor = Chrome.errorText
        if case .local = header.place, case .needsUser(let text) = header.availability { reason.stringValue = text; reason.isHidden = false }
        else { reason.stringValue = ""; reason.isHidden = true }
        toolTip = ([header.name, identity.stringValue, reason.stringValue].filter { !$0.isEmpty }).joined(separator: "\n")
        setAccessibilityLabel(toolTip)
        switch header.disclosure {
        case .open: children.content = []; setAccessibilityValue(1)
        case .folded(let summary): children.content = summary; setAccessibilityValue(0)
        }
        children.metrics = metrics
        children.alphaValue = available ? 1 : children.theme.outageAlpha
        updateControls()
    }

    private func updateControls() {
        guard let header else { return }
        let available = header.availability == .ready
        create.isHidden = !available || !hovered
        open.isHidden = !available || !hovered || header.presence == .selected
        reconnect.isHidden = true
        spinner.isHidden = true
        mark.isHidden = !available || hovered || header.presence != .elsewhere
        spinner.stopAnimation(nil)
        if case .local = header.place {
            switch header.availability {
            case .ready: break
            case .recovering: spinner.isHidden = false; spinner.startAnimation(nil)
            case .needsUser: reconnect.isHidden = false
            }
        }
    }

    private func configureSymbols() {
        for (button, symbol, size, weight) in [(create, "plus", metrics.sessionPlusGlyph, NSFont.Weight.semibold),
                                              (open, "rectangle.on.rectangle", metrics.sessionWindowGlyph, .regular),
                                              (reconnect, "arrow.clockwise", metrics.sessionPlusGlyph, .semibold)] {
            button.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)?.withSymbolConfiguration(.init(pointSize: size, weight: weight))
            button.contentTintColor = Chrome.inkSecondary
        }
        mark.image = NSImage(systemSymbolName: "macwindow", accessibilityDescription: "Open in another window")?.withSymbolConfiguration(.init(pointSize: metrics.sessionWindowGlyph, weight: .regular))
        mark.contentTintColor = Chrome.inkTertiary
    }

    override func layout() {
        super.layout()
        guard let header else { return }
        let base: CGFloat = switch header.place { case .local: metrics.sessionLocalHeight; case .remote: metrics.sessionRemoteHeight }
        let center = gap + base / 2
        var right = bounds.width - metrics.sessionInset
        for button in [open, create, reconnect] where !button.isHidden {
            button.frame = NSRect(x: right - metrics.sessionControlSize.width + metrics.sessionControlOverhang, y: center - metrics.sessionControlSize.height / 2, width: metrics.sessionControlSize.width, height: metrics.sessionControlSize.height)
            right -= metrics.sessionControlSize.width - 2 * metrics.sessionControlOverhang + metrics.sessionControlGap
        }
        if !mark.isHidden {
            mark.frame = NSRect(x: right - metrics.sessionWindowGlyph, y: center - metrics.sessionControlSize.height / 2, width: metrics.sessionWindowGlyph, height: metrics.sessionControlSize.height)
            right -= metrics.sessionWindowGlyph + metrics.sessionControlGap
        }
        if !spinner.isHidden {
            spinner.frame = NSRect(x: right - metrics.sessionSpinner, y: center - metrics.sessionSpinner / 2, width: metrics.sessionSpinner, height: metrics.sessionSpinner)
            right -= metrics.sessionSpinner + metrics.sessionControlGap
        }
        let left = metrics.sessionInset
        let available = max(0, right - left)
        let remote: Bool = if case .remote = header.place { true } else { false }
        let font = remote ? metrics.sessionRemoteFont : metrics.sessionLocalFont
        let natural = ceil(name.cell?.cellSize.width ?? name.fittingSize.width)
        let full = children.preferredWidth
        let minimum = min(natural, metrics.sessionMinimumName)
        let cluster: CGFloat
        if full > 0, available >= minimum + metrics.sessionControlGap + full {
            children.maximumDots = 6
            cluster = full
        } else if full > 0, available >= minimum + metrics.sessionControlGap + children.countWidth {
            children.maximumDots = 0
            cluster = children.countWidth
        } else { cluster = 0 }
        let nameWidth = min(natural, max(0, available - (cluster > 0 ? metrics.sessionControlGap + cluster : 0)))
        let line: CGFloat = remote ? metrics.sessionNameLine : base
        name.frame = NSRect(x: left, y: 0, width: nameWidth, height: line)
        identity.frame = NSRect(x: left, y: 0, width: available, height: metrics.sessionIdentityLine)
        let baselineGap = metrics.sessionNameLine + identity.firstBaselineOffsetFromTop - name.firstBaselineOffsetFromTop
        let nameCenter = remote ? center - baselineGap / 2 : center
        name.frame.origin.y = metrics.capitalBaseline(font, center: nameCenter) - name.firstBaselineOffsetFromTop
        identity.frame.origin.y = name.frame.minY + metrics.sessionNameLine
        reason.frame = NSRect(x: left, y: gap + base, width: max(0, bounds.width - 2 * left), height: metrics.detailLine)
        children.isHidden = cluster == 0
        children.frame = NSRect(x: left + nameWidth + metrics.sessionControlGap, y: nameCenter - metrics.sessionControlSize.height / 2, width: cluster, height: metrics.sessionControlSize.height)
    }

    override func updateTrackingAreas() {
        for area in trackingAreas { removeTrackingArea(area) }
        super.updateTrackingAreas()
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
    }
    override func mouseEntered(with event: NSEvent) { hovered = true; updateControls(); needsLayout = true }
    override func mouseExited(with event: NSEvent) { hovered = false; updateControls(); needsLayout = true }
    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let hit = super.hitTest(point) else { return nil }
        return [create, open, reconnect].contains { hit === $0 || hit.isDescendant(of: $0) } ? hit : self
    }
    func handleMouseDown(_ event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        if let button = [create, open, reconnect].first(where: { !$0.isHidden && $0.frame.contains(point) }) { button.mouseDown(with: event) }
        else { mouseDown(with: event) }
    }
    override func mouseDown(with event: NSEvent) {
        if event.modifierFlags.contains(.control) {
            if let header, let menu = contextMenu(header.target) { NSMenu.popUpContextMenu(menu, with: event, for: self) }
            return
        }
        if let header { fold(header.target) }
    }
    override func menu(for event: NSEvent) -> NSMenu? { header.flatMap { contextMenu($0.target) } }
    override func accessibilityPerformPress() -> Bool {
        guard let header else { return false }
        fold(header.target)
        return true
    }
}
