import AppKit
import CoreText
import SidebarFeed

final class NewSessionCell: NSTableCellView {
    static let id = NSUserInterfaceItemIdentifier("new-session")
    private let button = SidebarTextButton()
    var action: () -> Void = {}
    func press() { action() }
    var gap: CGFloat = 0 { didSet { needsLayout = true } }
    var metrics: SidebarMetrics { didSet { update(); needsLayout = true } }
    var theme = Chrome.defaultTheme { didSet { update() } }
    override var isFlipped: Bool { true }
    init(_ metrics: SidebarMetrics) {
        self.metrics = metrics
        super.init(frame: .zero)
        identifier = Self.id
        button.alignment = .left
        button.setAccessibilityLabel("New Session on Local")
        addSubview(button)
        button.invoke = { [weak self] in self?.press() }
        update()
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
    private func update() {
        button.title = "+ new session"
        button.font = metrics.actionFont
        button.theme = theme
        button.ink = .secondary
    }
    override func layout() {
        super.layout()
        let reference = NSTextField(labelWithString: "k")
        reference.font = metrics.sessionNameFont
        let line = CTLineCreateWithAttributedString(NSAttributedString(string: "k", attributes: [.font: metrics.sessionNameFont]))
        let advance = CGFloat(CTLineGetTypographicBounds(line, nil, nil, nil))
        let inset = ((reference.cell?.cellSize.width ?? advance) - advance) / 2
        let left = metrics.sessionInset + inset + CTLineGetImageBounds(line, nil).minX
        button.frame = NSRect(x: left, y: gap, width: max(0, bounds.width - left - metrics.markInset), height: max(0, bounds.height - gap))
    }
}

final class SessionHeaderCell: NSTableCellView {
    static let id = NSUserInterfaceItemIdentifier("session-header")
    var action: (SessionMenuRow.Target, SessionAction) -> Void = { _, _ in }
    var fold: (SessionMenuRow.Target) -> Void = { _ in }
    var contextMenu: (SessionMenuRow.Target) -> NSMenu? = { _ in nil }
    var metrics: SidebarMetrics { didSet { if metrics != oldValue { update(); needsLayout = true } } }
    var gap: CGFloat = 0 { didSet { needsLayout = true } }
    var theme = Chrome.defaultTheme { didSet { guard theme != oldValue else { return }; updateColors() } }
    private var header: SessionHeader?
    var refusesPaneDrag = false { didSet { updateColors() } }
    private let name = NSTextField(labelWithString: "")
    private let reason = NSTextField(labelWithString: "")
    private let disclosure = SidebarTextButton()
    private let mark = NSImageView()
    private let working = WorkingDots()
    private let create = SidebarTextButton()
    private let open = SidebarTextButton()
    private let reconnect = SidebarTextButton()
    private let children: SidebarChildren
    private var hovered = false
    private var cachedName: (name: String, font: NSFont, text: SidebarText)?
    private var isClosed: Bool {
        guard let header else { return false }
        switch header.disclosure { case .closed, .opening: return true; case .open, .folded: return false }
    }
    private var isOpening: Bool { if case .opening = header?.disclosure { true } else { false } }
    override var isFlipped: Bool { true }

    init(_ metrics: SidebarMetrics) {
        self.metrics = metrics
        children = SidebarChildren(metrics)
        super.init(frame: .zero)
        identifier = Self.id
        for label in [name, reason] {
            label.lineBreakMode = .byTruncatingTail
            label.maximumNumberOfLines = 1
            label.isSelectable = false
            label.isEditable = false
        }
        for view in [name, reason, disclosure, mark, working, create, open, reconnect, children] { addSubview(view) }
        create.setAccessibilityLabel("New Window")
        open.setAccessibilityLabel("Open in New Window")
        reconnect.setAccessibilityLabel("Reconnect")
        disclosure.setAccessibilityElement(false)
        create.invoke = { [weak self] in
            guard let self, let header else { return }
            action(header.target, NSApp.currentEvent?.modifierFlags.contains(.option) == true ? .newAgent : .newWindow)
        }
        open.invoke = { [weak self] in
            guard let self, let header else { return }
            guard !isOpening else { return }
            action(header.target, .openWindow)
        }
        reconnect.invoke = { [weak self] in
            guard let self, let header else { return }
            action(header.target, .reconnect)
        }
        setAccessibilityElement(true)
        setAccessibilityRole(.disclosureTriangle)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    func configure(_ header: SessionHeader) { self.header = header; update(); needsLayout = true }

    private func update() {
        guard let header else { return }
        name.stringValue = header.name
        setAccessibilityRole(isClosed ? .button : .disclosureTriangle)
        name.font = isClosed ? metrics.stoppedNameFont : metrics.sessionNameFont
        reason.font = isClosed ? .systemFont(ofSize: metrics.detail) : metrics.actionFont
        if isClosed { reason.stringValue = isOpening ? "starting" : "stopped" }
        else if case .local = header.place, case .needsUser(let text) = header.availability { reason.stringValue = text }
        else { reason.stringValue = "" }
        reason.isHidden = reason.stringValue.isEmpty
        toolTip = [header.name, reason.stringValue].filter { !$0.isEmpty }.joined(separator: "\n")
        setAccessibilityLabel(isClosed ? header.name + ", " + reason.stringValue : toolTip)
        switch header.disclosure {
        case .open: children.content = []; disclosure.isHidden = true; setAccessibilityValue(1)
        case .folded(let summary): children.content = summary; disclosure.isHidden = false; setAccessibilityValue(0)
        case .closed, .opening: children.content = []; disclosure.isHidden = true; setAccessibilityValue(nil)
        }
        disclosure.title = "›"
        disclosure.font = metrics.code
        disclosure.verticalAlignment = .inkCenter
        disclosure.alignment = .right
        children.metrics = metrics
        for (button, title, font) in [(create, "+", metrics.code), (open, "↗", metrics.actionFont), (reconnect, "Reconnect", metrics.actionFont)] {
            button.title = title
            button.font = font
            button.imagePosition = .noImage
            button.ink = button === reconnect ? .reconnect : button === open ? .ink : .faint
            button.verticalAlignment = button === reconnect ? .capitalBaseline : .inkCenter
            button.alignment = button === reconnect ? .center : .right
        }
        mark.image = NSImage(systemSymbolName: "macwindow", accessibilityDescription: "Open in another window")?.withSymbolConfiguration(.init(pointSize: metrics.sessionWindowGlyph, weight: .regular))
        updateColors()
        updateControls()
    }

    private func updateColors() {
        guard let header else { return }
        alphaValue = header.availability == .ready && !refusesPaneDrag ? 1 : theme.outageAlpha
        name.textColor = isClosed ? theme.secondary : theme.ink
        reason.textColor = isClosed ? theme.faint : theme.error
        children.theme = theme
        working.color = theme.faint
        mark.contentTintColor = theme.faint
        for button in [disclosure, create, open, reconnect] { button.theme = theme }
    }

    private func updateControls() {
        guard let header else { return }
        let available = header.availability == .ready
        create.isHidden = !available || isClosed
        open.isHidden = !available || !hovered || header.presence == .selected || isOpening
        mark.isHidden = !available || !open.isHidden || header.presence != .elsewhere
        reconnect.isHidden = true
        working.isHidden = !isOpening
        if !isClosed, case .local = header.place {
            switch header.availability {
            case .ready: break
            case .recovering: working.isHidden = false
            case .needsUser: reconnect.isHidden = false
            }
        }
    }

    override func layout() {
        super.layout()
        guard let header else { return }
        let left = metrics.sessionInset
        let top = gap + metrics.sessionTop
        name.frame = NSRect(x: left, y: top, width: 0, height: metrics.sessionNameLine)
        let baseline = top + name.firstBaselineOffsetFromTop
        let center = baseline - metrics.sessionNameFont.capHeight / 2
        var right = bounds.width - metrics.markInset
        create.frame = NSRect(x: right - metrics.sessionControlSize.width, y: center - metrics.sessionControlSize.height / 2, width: metrics.sessionControlSize.width, height: metrics.sessionControlSize.height)
        working.frame = NSRect(x: right - WorkingDots.width, y: center - metrics.sessionControlSize.height / 2, width: WorkingDots.width, height: metrics.sessionControlSize.height)
        if isClosed {
            open.frame = create.frame
            let stopWidth = ceil(reason.cell?.cellSize.width ?? 0)
            if !open.isHidden { right = open.frame.minX - 6 }
            else if !working.isHidden { right = working.frame.minX - 6 }
            let natural = ceil(name.cell?.cellSize.width ?? 0)
            name.frame.size.width = min(natural, max(0, right - left - 6 - stopWidth))
            let font = metrics.stoppedNameFont
            let text: SidebarText
            if let cachedName, cachedName.name == header.name, cachedName.font == font { text = cachedName.text }
            else {
                text = SidebarText(header.name, font: font)
                cachedName = (header.name, font, text)
            }
            let advance = CGFloat(CTLineGetTypographicBounds(text.line, nil, nil, nil))
            let inset = (natural - advance) / 2
            let ink = text.bounds
            let end = name.frame.minX + min(inset + ink.maxX, max(0, name.frame.width - inset))
            reason.frame = NSRect(x: end + 6, y: 0, width: stopWidth, height: metrics.detailLine)
            reason.frame.origin.y = baseline - reason.firstBaselineOffsetFromTop
            children.isHidden = true
            return
        }
        if !create.isHidden {
            create.frame.origin.x = max(create.frame.minX, create.frame.maxX - create.textInk.width - metrics.sessionPlusGap / 2)
            create.frame.size.width = bounds.width - metrics.markInset - create.frame.minX
            right = create.frame.maxX - create.textInk.width - metrics.sessionPlusGap
        }
        else if !working.isHidden { right = working.frame.minX - metrics.sessionControlGap }
        let full = children.preferredWidth
        let available = max(0, right - left)
        let natural = ceil(name.cell?.cellSize.width ?? name.fittingSize.width)
        let foldWidth: CGFloat = disclosure.isHidden ? 0 : disclosure.textInk.width
        let openWidth: CGFloat = !open.isHidden || !mark.isHidden ? metrics.sessionControlSize.width + metrics.sessionOpenGap : 0
        let minimum = min(natural, metrics.sessionMinimumName)
        let cluster: CGFloat
        if full > 0, available >= minimum + openWidth + foldWidth + metrics.sessionFoldGap + full + metrics.sessionControlGap { children.maximumDots = 6; cluster = full }
        else if full > 0, available >= minimum + openWidth + foldWidth + metrics.sessionFoldGap + children.countWidth + metrics.sessionControlGap { children.maximumDots = 0; cluster = children.countWidth }
        else { cluster = 0 }
        children.isHidden = cluster == 0
        children.frame = NSRect(x: right - cluster, y: center - metrics.sessionControlSize.height / 2, width: cluster, height: metrics.sessionControlSize.height)
        if cluster > 0 { right = children.frame.minX - metrics.sessionFoldGap }
        disclosure.frame = NSRect(x: right - metrics.closedFoldWidth, y: center - metrics.sessionControlSize.height / 2, width: metrics.closedFoldWidth, height: metrics.sessionControlSize.height)
        if foldWidth > 0 { right -= foldWidth }
        if openWidth > 0 {
            right -= metrics.sessionOpenGap
            let rect = NSRect(x: right - metrics.sessionControlSize.width, y: center - metrics.sessionControlSize.height / 2, width: metrics.sessionControlSize.width, height: metrics.sessionControlSize.height)
            open.frame = rect; mark.frame = rect
            right = rect.minX
        }
        name.frame.size.width = min(natural, max(0, right - left - metrics.sessionControlGap))
        let base = metrics.sessionBaseHeight
        let reconnectWidth = ceil((reconnect.title as NSString).size(withAttributes: [.font: metrics.actionFont]).width)
        reason.frame = NSRect(x: left, y: gap + base, width: min(ceil(reason.cell?.cellSize.width ?? 0), max(0, bounds.width - left - metrics.markInset - reconnectWidth - metrics.reasonGap)), height: metrics.actionLine)
        reconnect.frame = NSRect(x: reason.frame.maxX + metrics.reasonGap, y: gap + base, width: reconnectWidth, height: metrics.actionLine)
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        if isClosed, (superview as? NSTableRowView)?.isSelected == true,
           (enclosingScrollView?.documentView as? Table)?.keyboardSelection == true,
           window?.firstResponder === enclosingScrollView?.documentView {
            theme.accent.setStroke()
            let outline = NSBezierPath(rect: NSRect(x: 0.5, y: gap + 0.5, width: bounds.width - 1, height: bounds.height - gap - 1))
            outline.lineWidth = 1
            outline.stroke()
        }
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
        if let header, !isOpening { fold(header.target) }
    }
    override func menu(for event: NSEvent) -> NSMenu? { header.flatMap { contextMenu($0.target) } }
    override func accessibilityPerformPress() -> Bool {
        guard let header, !isOpening else { return false }
        fold(header.target)
        return true
    }
}
