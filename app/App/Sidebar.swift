import AppKit
import SidebarFeed
import KoModel

final class SidebarSeparator: NSView {
    var color = Chrome.hairline { didSet { needsDisplay = true } }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    override func draw(_ dirtyRect: NSRect) { color.setFill(); bounds.fill() }
}

final class SidebarShadow: NSView {
    var card = NSRect.zero { didSet { if card != oldValue { needsDisplay = true } } }
    override func setFrameSize(_ newSize: NSSize) {
        let previous = bounds.size
        super.setFrameSize(newSize)
        if bounds.size != previous { needsDisplay = true }
    }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    override func draw(_ dirtyRect: NSRect) {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            bounds.clip()
            let shadow = NSShadow()
            let clip = NSBezierPath(rect: bounds)
            clip.append(NSBezierPath(roundedRect: card, xRadius: 18, yRadius: 18))
            clip.windingRule = .evenOdd
            clip.addClip()
            shadow.shadowOffset = NSSize(width: 0, height: -4)
            let path = NSBezierPath(roundedRect: card.insetBy(dx: 2, dy: 2), xRadius: 16, yRadius: 16)
            let dark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let shadowStyle = Chrome.sidebarShadow(dark: dark)
            shadow.shadowBlurRadius = shadowStyle.blur
            shadow.shadowColor = shadowStyle.color
            shadow.set()
            Chrome.shadowMask.setFill()
            path.fill()
        }
    }
}

final class Sidebar: NSSplitViewController, NSToolbarDelegate, NSMenuItemValidation {
    private static let toolbarButtonWidth: CGFloat = 32
    private static let toolbarButtonHeight: CGFloat = 28
    private static let newWindowGap: CGFloat = 6
    private static let toolbarTrailingInset: CGFloat = 7
    private final class ToolbarButtonCell: NSButtonCell {
        override func hitTest(for event: NSEvent, in cellFrame: NSRect, of controlView: NSView) -> NSCell.HitResult {
            guard isEnabled, cellFrame.contains(controlView.convert(event.locationInWindow, from: nil)) else { return [] }
            return [.contentArea, .trackableArea]
        }
    }

    private final class ToolbarControlsHost: NSView {
        let toggle = MouseButton(frame: .zero)
        let newWindow = IconButton("plus", "New Window", hoverStyle: .iconOnly)
        static func contentWidth(docked: Bool) -> CGFloat {
            (docked ? Sidebar.toolbarButtonWidth + Sidebar.newWindowGap : 0) + Sidebar.toolbarButtonWidth + Sidebar.toolbarTrailingInset
        }
        enum Mode { case hidden, session }
        var mode = Mode.hidden { didSet {
            newWindow.isHidden = mode == .hidden
            needsLayout = true
        } }
        private var docked: Bool { mode != .hidden }
        override var intrinsicContentSize: NSSize { NSSize(width: Self.contentWidth(docked: docked), height: Sidebar.toolbarButtonHeight) }
        override func layout() {
            super.layout()
            newWindow.frame = NSRect(x: 0, y: 0, width: Sidebar.toolbarButtonWidth, height: Sidebar.toolbarButtonHeight)
            toggle.frame = NSRect(x: docked ? Sidebar.toolbarButtonWidth + Sidebar.newWindowGap : 0, y: 0,
                                  width: Sidebar.toolbarButtonWidth, height: Sidebar.toolbarButtonHeight)
        }
        init(sidebar: Sidebar) {
            super.init(frame: .zero)
            toggle.cell = ToolbarButtonCell()
            toggle.image = NSImage(systemSymbolName: "sidebar.left", accessibilityDescription: "Toggle Sidebar")?.withSymbolConfiguration(IconButton.sidebarSymbols)
            toggle.imagePosition = .imageOnly
            toggle.target = sidebar
            toggle.action = #selector(NSSplitViewController.toggleSidebar(_:))
            toggle.isBordered = false
            toggle.toolTip = "Toggle Sidebar"
            toggle.setAccessibilityLabel("Toggle Sidebar")
            newWindow.isHidden = true
            newWindow.invoke = { [weak self, weak sidebar] in
                guard let self, let sidebar else { return }
                switch mode {
                case .session: sidebar.tabs.addWindow.invoke()
                case .hidden: break
                }
            }
            addSubview(toggle)
            addSubview(newWindow)
        }
        required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
    }

    private final class ToolbarTitleHost: NSView {
        weak var button: SessionTitleButton?
        weak var sidebar: Sidebar?
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            NotificationCenter.default.removeObserver(self, name: NSWindow.didResizeNotification, object: nil)
            if let window {
                NotificationCenter.default.addObserver(self, selector: #selector(hostResized), name: NSWindow.didResizeNotification, object: window)
            }
            sidebar?.view.needsLayout = true
        }
        @objc private func hostResized() {
            if let window { sidebar?.resizeToolbarHost(window) }
        }
        override func layout() {
            super.layout()
            hostResized()
        }
        override func hitTest(_ point: NSPoint) -> NSView? {
            !isHiddenOrHasHiddenAncestor && bounds.contains(convert(point, from: superview)) ? self : nil
        }
        private var press: NSEvent?
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
            guard let sidebar else { return false }
            return sidebar.sessionMenuIsOpen()
        }
        override var mouseDownCanMoveWindow: Bool { false }
        override func menu(for event: NSEvent) -> NSMenu? {
            press = nil
            return sidebar?.sessionContextMenu()
        }
        override func mouseDown(with event: NSEvent) {
            if event.modifierFlags.contains(.control) {
                press = nil
                if let menu = sidebar?.sessionContextMenu() { NSMenu.popUpContextMenu(menu, with: event, for: self) }
            } else { press = event }
        }
        override func mouseDragged(with event: NSEvent) {
            guard let press, hypot(event.locationInWindow.x - press.locationInWindow.x, event.locationInWindow.y - press.locationInWindow.y) >= 4 else { return }
            self.press = nil
            window?.performDrag(with: press)
        }
        override func mouseUp(with event: NSEvent) {
            guard press != nil else { return }
            press = nil
            button?.performClick(nil)
        }
    }

    private final class ToolbarSectionHost: NSView {
        enum Mode: Equatable { case docked, grouped, closed, floating }
        private static let chevronGap: CGFloat = 0
        private let title = ToolbarTitleHost()
        let button = SessionTitleButton(frame: .zero)
        let controls: ToolbarControlsHost
        private lazy var fixedWidth = widthAnchor.constraint(equalToConstant: 0)
        private lazy var minimumWidth = widthAnchor.constraint(greaterThanOrEqualToConstant: 0)
        var mode: Mode = .docked { didSet { if mode != oldValue { refreshSize() } } }
        private var closedWidth: CGFloat { occupiedWidth(button.width(limitedTo: 200)) + controls.intrinsicContentSize.width }
        override var intrinsicContentSize: NSSize {
            NSSize(width: mode == .closed ? closedWidth : 10000, height: 28)
        }
        override var mouseDownCanMoveWindow: Bool { true }
        init(sidebar: Sidebar) {
            controls = ToolbarControlsHost(sidebar: sidebar)
            button.title = ""
            super.init(frame: NSRect(x: 0, y: 0, width: 0, height: 28))
            translatesAutoresizingMaskIntoConstraints = false
            setContentHuggingPriority(.init(1), for: .horizontal)
            setContentCompressionResistancePriority(.init(1), for: .horizontal)
            title.button = button
            title.sidebar = sidebar
            addSubview(title)
            addSubview(controls)
            title.addSubview(button)
            NSLayoutConstraint.activate([
                minimumWidth,
                widthAnchor.constraint(lessThanOrEqualToConstant: 10000),
                heightAnchor.constraint(equalToConstant: 28),
            ])
            refreshSize()
        }
        required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
        private func buttonFrame(width: CGFloat) -> NSRect {
            button.frame(forAlignmentRect: NSRect(x: 0, y: 0, width: width, height: button.intrinsicContentSize.height))
        }
        private func occupiedWidth(_ width: CGFloat) -> CGFloat {
            let frame = buttonFrame(width: width)
            let chevron = button.cell?.imageRect(forBounds: NSRect(origin: .zero, size: frame.size)) ?? .zero
            return max(width, frame.minX + chevron.maxX + Self.chevronGap)
        }
        override func layout() {
            super.layout()
            let size = controls.intrinsicContentSize
            controls.frame = NSRect(x: bounds.maxX - size.width, y: bounds.midY - size.height / 2, width: size.width, height: size.height)
            controls.needsLayout = true
            if mode == .grouped { title.frame = .zero; return }
            let available = max(0, controls.frame.minX - bounds.minX)
            var width = min(mode == .closed ? button.width(limitedTo: 200) : button.intrinsicContentSize.width, available)
            if occupiedWidth(width) > available {
                var lower: CGFloat = 0
                var upper = width
                while upper - lower > 0.125 {
                    let middle = (lower + upper) / 2
                    if occupiedWidth(middle) <= available { lower = middle }
                    else { upper = middle }
                }
                width = lower
            }
            let height = button.intrinsicContentSize.height
            title.frame = NSRect(x: bounds.minX, y: bounds.midY - height / 2,
                                 width: width, height: height)
            button.frame = buttonFrame(width: width)
        }
        func refreshSize() {
            controls.mode = mode == .docked ? .session : .hidden
            title.isHidden = mode == .grouped
            button.setAccessibilityElement(!title.isHidden)
            minimumWidth.constant = (title.isHidden ? 0 : button.chevronWidth + Self.chevronGap) + controls.intrinsicContentSize.width
            fixedWidth.constant = closedWidth
            fixedWidth.isActive = mode == .closed
            invalidateIntrinsicContentSize()
            needsLayout = true
        }
    }

    private final class ToolbarTabsHost: NSView {
        override var mouseDownCanMoveWindow: Bool { true }
        override var intrinsicContentSize: NSSize { NSSize(width: 10000, height: 28) }
    }

    private final class CardEdge: NSView {
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }
    private let cardEdge = CardEdge()
    private let cardMask = CAShapeLayer()
    func paneDrop(at point: NSPoint, source: PaneID, arrived: WindowID? = nil) -> PaneDropPlace {
        guard let window = view.window else { return .refuses }
        if !window.frame.contains(window.convertPoint(toScreen: point)) { return .panes }
        if content.bounds.contains(content.convert(point, from: nil)),
           !(isFloating && cardEdge.bounds.contains(cardEdge.convert(point, from: nil))) { return .panes }
        if !list.isHiddenOrHasHiddenAncestor, list.bounds.contains(list.convert(point, from: nil)) {
            return list.paneDropPlace(at: point, source: source, arrived: arrived)
        }
        return .refuses
    }
    #if KIDO_VISUAL
    var visualCard: NSView { cardEdge }
    var visualSeparator: NSView { separator }
    var visualNewWindow: IconButton { toolbarControls.newWindow }
    var visualToggle: NSButton { toolbarControls.toggle }
    #endif
    private let separator = SidebarSeparator()
    private let shadow = SidebarShadow()
    var separatorColor: NSColor = Chrome.hairline {
        didSet {
            separator.color = separatorColor
            tabs.refreshHeader()
        }
    }
    let list: SidebarView
    let content = NSView()
    let tabs = WindowTabs()
    private final class TerminalHost: NSView {
        weak var sidebar: Sidebar?
        override func resizeSubviews(withOldSize oldSize: NSSize) {
            super.resizeSubviews(withOldSize: oldSize)
            sidebar?.view.needsLayout = true
        }
    }
    lazy var terminalHost: NSView = {
        let host = TerminalHost()
        host.sidebar = self
        return host
    }()
    private let dock = NSView()
    private(set) var isFloating = false
    private var leading: NSLayoutConstraint!
    private var top: NSLayoutConstraint!
    var hasPaneHeader: Bool { isCollapsed || isFloating }
    private var dockedGlass: NSGlassEffectView? {
        var parent = dock.superview
        while let view = parent {
            if let glass = view as? NSGlassEffectView { return glass }
            parent = view.superview
        }
        return nil
    }
    private final class Outside: NSView {
        var dismiss: () -> Void = {}
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
        override func mouseDown(with event: NSEvent) { dismiss() }
        override func rightMouseDown(with event: NSEvent) { dismiss() }
    }
    private var outside: Outside?
    private var resignKey: NSObjectProtocol?
    var focusTerminal: () -> Void = {}
    private var sidebarItem: NSSplitViewItem!
    private var collapseObservation: NSKeyValueObservation?
    var minSidebarWidth: CGFloat { list.metrics.minimumWidth }
    var maxSidebarWidth: CGFloat { list.metrics.maximumWidth }
    static let minSize = NSSize(width: 800, height: 500)
    var isCollapsed: Bool {
        get { sidebarItem.isCollapsed }
        set {
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0
                context.allowsImplicitAnimation = false
                sidebarItem.isCollapsed = newValue
                view.needsLayout = true
                view.window?.contentView?.superview?.layoutSubtreeIfNeeded()
                viewDidLayout()
            }
        }
    }
    enum Change { case layout, filter }
    var changed: (Change) -> Void = { _ in }
    var showSessionMenu: () -> Void = {}
    var sessionContextMenu: () -> NSMenu? = { nil }
    var sessionPresentationChanged: () -> Void = {}
    var filter: SidebarFilter {
        get { list.filter }
        set {
            let previous = list.filter
            guard previous != newValue else { return }
            list.filter = newValue
            if previous.grouped != newValue.grouped { view.needsLayout = true }
            changed(.filter)
        }
    }
    var sessionMenuIsOpen: () -> Bool = { false }
    final class SessionTitleButton: MouseButton {
        private static let nameFont = NSFont.systemFont(ofSize: 14, weight: .semibold)
        var detailFontSize: CGFloat = 10 { didSet {
            fullHost = nil
            fittedHost = nil
            invalidateIntrinsicContentSize()
            needsDisplay = true
        } }
        private var hostFont: NSFont { .systemFont(ofSize: detailFontSize + 1, weight: .regular) }
        private static let chevron = SidebarText("⌄", font: NSFont.monospacedSystemFont(ofSize: 13, weight: .regular))
        private final class TitleCell: NSButtonCell {
            override func titleRect(forBounds bounds: NSRect) -> NSRect {
                (controlView as? SessionTitleButton)?.geometry(in: bounds).name ?? .zero
            }
            override func imageRect(forBounds bounds: NSRect) -> NSRect {
                (controlView as? SessionTitleButton)?.geometry(in: bounds).chevron ?? .zero
            }
            override func draw(withFrame cellFrame: NSRect, in controlView: NSView) {
                (controlView as? SessionTitleButton)?.drawIdentity(in: cellFrame)
            }
        }
        private let working = WorkingDots()
        var starting = false { didSet { working.isHidden = !starting; fittedName = nil; invalidateIntrinsicContentSize(); needsLayout = true; needsDisplay = true } }
        var theme = Chrome.defaultTheme { didSet { working.color = theme.faint; needsDisplay = true } }
        private var hovered = false
        private var fullName: SidebarText?
        private var fullHost: SidebarText?
        private var fittedName: (width: CGFloat, text: SidebarText)?
        private var fittedHost: (width: CGFloat, text: SidebarText)?
        override var title: String { didSet {
            fullName = nil
            fittedName = nil
            invalidateIntrinsicContentSize()
            needsDisplay = true
        } }
        var hostLabel: String? { didSet {
            fullHost = nil
            fittedHost = nil
            invalidateIntrinsicContentSize()
            needsDisplay = true
        } }
        override var isFlipped: Bool { true }
        override init(frame: NSRect) {
            super.init(frame: frame)
            cell = TitleCell(textCell: "")
            font = Self.nameFont
            working.isHidden = true
            addSubview(working)
        }
        required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
        private var nameText: SidebarText {
            if let fullName { return fullName }
            let text = SidebarText(title, font: Self.nameFont)
            fullName = text
            return text
        }
        private var hostText: SidebarText {
            if let fullHost { return fullHost }
            let text = SidebarText(hostLabel ?? "", font: hostFont)
            fullHost = text
            return text
        }
        private func truncated(_ text: String, full: SidebarText, font: NSFont, width: CGFloat) -> SidebarText {
            if full.bounds.width <= width { return full }
            let characters = Array(text)
            var lower = 0, upper = characters.count
            while lower < upper {
                let middle = (lower + upper + 1) / 2
                if SidebarText(String(characters.prefix(middle)) + "…", font: font).bounds.width <= width { lower = middle }
                else { upper = middle - 1 }
            }
            let result = SidebarText(String(characters.prefix(lower)) + "…", font: font)
            return result.bounds.width <= width ? result : SidebarText("", font: font)
        }
        fileprivate var chevronWidth: CGFloat { Self.chevron.bounds.width + (starting ? 24 : 0) }
        override func layout() {
            super.layout()
            let geometry = geometry(in: bounds)
            working.frame = NSRect(x: geometry.name.maxX + 6, y: geometry.baseline - Self.nameFont.capHeight / 2 - 10, width: 18, height: 20)
        }
        private func geometry(in bounds: NSRect) -> (text: SidebarText, name: NSRect, chevron: NSRect, baseline: CGFloat) {
            let x = bounds.minX + 3
            let width = max(0, bounds.maxX - x - 6 - chevronWidth)
            if fittedName?.width != width { fittedName = (width, truncated(title, full: nameText, font: Self.nameFont, width: width)) }
            let name = fittedName?.text ?? nameText
            let ink = name.bounds
            let baseline = bounds.midY + Self.nameFont.capHeight / 2
            let frame = NSRect(x: x, y: baseline - Self.nameFont.ascender, width: ink.width, height: 22)
            let chevronInk = Self.chevron.bounds
            return (name, frame, NSRect(x: frame.maxX + 6 + (starting ? 24 : 0), y: baseline - Self.nameFont.xHeight / 2 - chevronInk.height / 2, width: chevronInk.width, height: chevronInk.height), baseline)
        }
        var textOrigin: NSPoint { geometry(in: bounds).name.origin }
        override var intrinsicContentSize: NSSize {
            let nameWidth = nameText.bounds.width + 6 + chevronWidth
            let hostWidth = hostLabel == nil ? 0 : 8 + hostText.bounds.width
            return NSSize(width: ceil(nameWidth + hostWidth + 3), height: 28)
        }
        fileprivate func width(limitedTo maximum: CGFloat) -> CGFloat {
            let insets = alignmentRectInsets
            return min(max(0, maximum - insets.left - insets.right), intrinsicContentSize.width)
        }
        private func drawIdentity(in bounds: NSRect) {
            let geometry = geometry(in: bounds)
            let chevron = Self.chevron
            var lines: [(SidebarText, CGFloat, CGFloat, NSColor)] = [
                (geometry.text, geometry.name.minX, geometry.baseline, theme.ink),
                (chevron, geometry.chevron.minX, geometry.chevron.minY + chevron.bounds.maxY, hovered ? theme.ink : theme.faint),
            ]
            if let hostLabel {
                let x = geometry.chevron.maxX + 8
                let width = max(0, bounds.maxX - x)
                if fittedHost?.width != width { fittedHost = (width, truncated(hostLabel, full: hostText, font: hostFont, width: width)) }
                lines.append((fittedHost?.text ?? hostText, x, geometry.baseline, theme.secondary))
            }
            for (text, x, baseline, color) in lines {
                text.draw(at: NSPoint(x: x - text.bounds.minX, y: baseline), color: color)
            }
        }
        override func mouseEntered(with event: NSEvent) { hovered = true; needsDisplay = true }
        override func mouseExited(with event: NSEvent) { hovered = false; needsDisplay = true }
        override func updateTrackingAreas() {
            for area in trackingAreas { removeTrackingArea(area) }
            super.updateTrackingAreas()
            addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
        }
    }
    private lazy var toolbarSection = ToolbarSectionHost(sidebar: self)
    private var toolbarControls: ToolbarControlsHost { toolbarSection.controls }
    var sessionTitle: SessionTitleButton { toolbarSection.button }
    func updateSession(_ model: SessionModel, hostLabel: String? = nil, starting: String? = nil) {
        updateSessionTitle(starting ?? model.sessions.first { $0.id == model.session }?.name ?? "", hostLabel: hostLabel, starting: starting != nil)
    }
    func updateSessionTitle(_ name: String, hostLabel: String?, starting: Bool = false) {
        guard sessionTitle.title != name || sessionTitle.hostLabel != hostLabel || sessionTitle.starting != starting else { return }
        sessionTitle.starting = starting
        sessionTitle.hostLabel = hostLabel
        sessionTitle.title = name
        sessionTitle.toolTip = hostLabel.map { "\(name) — \($0)" } ?? name
        sessionTitle.setAccessibilityLabel(starting ? name + ", starting" : name)
        sessionTitle.invalidateIntrinsicContentSize()
        toolbarSection.refreshSize()
    }
    @objc private func showSessions() {
        showSessionMenu()
    }
    var listBackground: NSColor? { didSet { view.needsLayout = true } }

    func updateAppearance(runtime: GhosttyRuntime) {
        list.metrics = SidebarMetrics(runtime.values.sidebar)
        sessionTitle.detailFontSize = list.metrics.detail
        sidebarItem.maximumThickness = maxSidebarWidth
        sidebarItem.minimumThickness = minSidebarWidth
        let width = dock.bounds.width
        let clamped = min(maxSidebarWidth, max(minSidebarWidth, width))
        if !isCollapsed, width != clamped { splitView.setPosition(clamped, ofDividerAt: 0) }
        let background = runtime.background
        let theme = runtime.chromeTheme
        tabs.theme = (theme, NSAppearance(named: background.isDark ? .darkAqua : .aqua))
        listBackground = background
        list.theme = theme
        sessionTitle.theme = theme
        separatorColor = list.theme.edge
        list.appearance = NSAppearance(named: background.isDark ? .darkAqua : .aqua)
        list.terminalDark = background.isDark
    }

    init(metrics: SidebarMetrics) {
        list = SidebarView(metrics: metrics)
        super.init(nibName: nil, bundle: nil)
        tabs.sidebar = self
        splitView.frame = NSRect(x: 0, y: 0, width: 900, height: 560)
        let controller = NSViewController()
        dock.addSubview(list)
        list.autoresizingMask = [.width, .height]
        controller.view = dock
        list.leave = { [weak self] in
            guard let self else { return }
            dismissFloating()
            focusTerminal()
        }
        sidebarItem = NSSplitViewItem(sidebarWithViewController: controller)
        sidebarItem.minimumThickness = minSidebarWidth
        sidebarItem.maximumThickness = maxSidebarWidth
        sidebarItem.canCollapse = true
        sidebarItem.allowsFullHeightLayout = true
        sidebarItem.canCollapseFromWindowResize = false
        sidebarItem.collapseBehavior = .preferResizingSiblingsWithFixedSplitView
        addSplitViewItem(sidebarItem)
        let terminal = NSViewController()
        terminalHost.addSubview(content)
        content.translatesAutoresizingMaskIntoConstraints = false
        leading = content.leadingAnchor.constraint(equalTo: terminalHost.safeAreaLayoutGuide.leadingAnchor)
        top = content.topAnchor.constraint(equalTo: terminalHost.safeAreaLayoutGuide.topAnchor)
        NSLayoutConstraint.activate([
            leading,
            content.trailingAnchor.constraint(equalTo: terminalHost.trailingAnchor),
            top,
            content.bottomAnchor.constraint(equalTo: terminalHost.bottomAnchor),
        ])
        terminal.view = terminalHost
        let terminalItem = NSSplitViewItem(viewController: terminal)
        terminalItem.minimumThickness = 200
        terminalItem.allowsFullHeightLayout = true
        terminalItem.automaticallyAdjustsSafeAreaInsets = true
        addSplitViewItem(terminalItem)
        collapseObservation = sidebarItem.observe(\.isCollapsed, options: [.new]) { [weak self] _, _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                if !background, !self.isFloating { UserDefaults.standard.set(self.isCollapsed, forKey: "sidebarCollapsed") }
                if self.isCollapsed, self.list.containsFocus { self.list.leave() }
                self.view.needsLayout = true
                self.changed(.layout)
            }
        }
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
    override func viewDidAppear() {
        super.viewDidAppear()
        view.needsLayout = true
    }
    var separatorWidth: CGFloat { 1 / (view.window?.backingScaleFactor ?? 2) }

    func headerDivider(in host: NSWindow) -> CGFloat? {
        guard let window = view.window, !isCollapsed, !(isFloating && window.styleMask.contains(.fullScreen)), let glass = dockedGlass else { return nil }
        let edge = glass.convert(NSPoint(x: glass.bounds.maxX, y: glass.bounds.maxY), to: nil)
        return host.convertPoint(fromScreen: window.convertPoint(toScreen: edge)).x
    }

    override func viewDidLayout() {
        super.viewDidLayout()
        let mode: ToolbarSectionHost.Mode = isFloating ? .floating : isCollapsed ? .closed : filter.grouped ? .grouped : .docked
        if toolbarSection.mode != mode {
            toolbarSection.mode = mode
            if mode == .grouped { sessionPresentationChanged() }
        }
        tabs.refreshHeader()
        if let root = view.window?.contentView?.superview, let glass = dockedGlass {
            var edge = glass.convert(glass.bounds, to: root)
            if isFloating, let window = view.window, let content = window.contentView {
                let contentBounds = content.convert(content.bounds, to: root)
                edge = NSRect(x: contentBounds.minX + 6, y: contentBounds.minY + 6,
                              width: edge.maxX - contentBounds.minX - 6,
                              height: contentBounds.height - 12 - (window.styleMask.contains(.fullScreen) ? window.frame.height - window.contentLayoutRect.maxY : 0))
                glass.wantsLayer = true
                cardMask.frame = glass.bounds
                cardMask.path = CGPath(roundedRect: glass.convert(edge, from: root), cornerWidth: 18, cornerHeight: 18, transform: nil)
                glass.layer?.mask = cardMask
            } else {
                glass.layer?.mask = nil
                edge.origin.y = root.bounds.minY
                edge.size.height = root.bounds.height
            }
            if cardEdge.superview !== root { root.addSubview(cardEdge, positioned: .above, relativeTo: nil) }
            cardEdge.frame = edge
            cardEdge.wantsLayer = true
            cardEdge.layer?.cornerRadius = 18
            cardEdge.layer?.borderWidth = separatorWidth
            list.effectiveAppearance.performAsCurrentDrawingAppearance { cardEdge.layer?.borderColor = Chrome.floatingListHairline.cgColor }
            cardEdge.isHidden = !isFloating
            if separator.superview !== root {
                root.addSubview(separator, positioned: .above, relativeTo: nil)
            }
            separator.frame = NSRect(x: edge.maxX, y: edge.minY,
                                     width: separatorWidth, height: edge.height)
            separator.isHidden = isCollapsed || isFloating
            if shadow.superview !== root { root.addSubview(shadow, positioned: .below, relativeTo: cardEdge) }
            if isFloating {
                shadow.frame = edge.insetBy(dx: -32, dy: -32).intersection(root.bounds)
                shadow.card = cardEdge.convert(cardEdge.bounds, to: shadow)
            }
            shadow.isHidden = !isFloating
        }
        list.frame = isFloating ? dock.convert(cardEdge.bounds.insetBy(dx: separatorWidth, dy: separatorWidth), from: cardEdge) : dock.bounds
        list.dockedPaneTop = hasPaneHeader ? nil : list.convert(terminalHost.bounds, from: terminalHost).minY
        list.clipsToBounds = true
        list.layer?.cornerRadius = isFloating ? 18 - separatorWidth : 0
        list.layer?.masksToBounds = isFloating
        list.layer?.borderWidth = 0
        if let outside, let root = outside.superview, let glass = dockedGlass {
            let area = content.convert(content.bounds, to: root)
            let left = glass.convert(glass.bounds, to: root).maxX
            outside.frame = NSRect(x: left, y: area.minY, width: max(0, area.maxX - left), height: area.height)
        }
        let left = terminalHost.safeAreaInsets.left
        if !background, view.window != nil, !isCollapsed, !isFloating, left >= minSidebarWidth {
            UserDefaults.standard.set(left, forKey: "nativeSidebarWidth")
        }
        tabs.isHidden = !hasPaneHeader
        if (top.secondItem === terminalHost) == hasPaneHeader {
            top.isActive = false
            top = content.topAnchor.constraint(equalTo: hasPaneHeader ? terminalHost.safeAreaLayoutGuide.topAnchor : terminalHost.topAnchor)
            top.isActive = true
        }
        if let toolbar = view.window?.toolbar {
            let desired = toolbarIdentifiers
            for index in toolbar.items.indices.reversed() where !desired.contains(toolbar.items[index].itemIdentifier) {
                toolbar.removeItem(at: index)
            }
            for (index, id) in desired.enumerated() where toolbar.items.count <= index || toolbar.items[index].itemIdentifier != id {
                toolbar.insertItem(withItemIdentifier: id, at: index)
            }
        }
        if let root = view.window?.contentView?.superview,
           let titlebar = root.subviews.first(where: { String(describing: type(of: $0)) == "NSTitlebarContainerView" }) {
            let right = hasPaneHeader ? root.bounds.maxX : dock.convert(dock.bounds, to: root).maxX
            titlebar.autoresizesSubviews = false
            titlebar.clipsToBounds = true
            let width = max(0, right - titlebar.frame.minX)
            if titlebar.frame.width != width { titlebar.setFrameSize(NSSize(width: width, height: titlebar.frame.height)) }
            // AppKit does not resize these children while their container disables autoresizing.
            for child in titlebar.subviews where String(describing: type(of: child)) == "NSTitlebarView" && child.frame.width != root.bounds.width {
                child.setFrameSize(NSSize(width: root.bounds.width, height: child.frame.height))
            }
            titlebar.autoresizesSubviews = hasPaneHeader
        }
        if let host = sessionTitle.window { resizeToolbarHost(host) }
        for item in view.window?.toolbar?.items ?? [] where item.itemIdentifier.rawValue == "sessionTitle" {
            item.view?.appearance = list.appearance
        }
        dockedGlass?.cornerRadius = 0
        dockedGlass?.shadow = nil
        if isFloating {
            // AppKit's full-height sidebar shadow extends past the inset card.
            for shadow in splitView.subviews where String(describing: type(of: shadow)) == "_NSSplitViewShadowView" { shadow.isHidden = true }
        }
        dockedGlass?.layer?.shadowOpacity = 0 // chrome-allow: disable the native glass shadow
        dockedGlass?.layer?.cornerRadius = 0
        dockedGlass?.layer?.masksToBounds = false
        list.layer?.backgroundColor = listBackground?.cgColor
        #if KIDO_VISUAL
        dockedGlass?.wantsLayer = true
        dockedGlass?.layer?.backgroundColor = isFloating ? listBackground?.cgColor : nil
        dockedGlass?.layer?.cornerRadius = 0
        #endif
    }
    private func resizeToolbarHost(_ host: NSWindow) {
        guard host !== view.window else { return }
        let width = toolbarBandWidth(in: host)
        guard abs(host.frame.width - width) > 0.5 else { return }
        var frame = host.frame
        frame.size.width = width
        host.setFrame(frame, display: false)
    }

    private func toolbarBandWidth(in host: NSWindow) -> CGFloat {
        guard let window = view.window else { return host.frame.width }
        let right = hasPaneHeader ? window.frame.maxX : window.convertPoint(toScreen: dock.convert(NSPoint(x: dock.bounds.maxX, y: dock.bounds.maxY), to: nil)).x
        // AppKit rounds the full-screen toolbar window's width up to whole points; a half-point sidebar edge would put the separator under that window.
        return max(0, floor(right - host.frame.minX))
    }

    private var toolbarIdentifiers: [NSToolbarItem.Identifier] {
        var ids: [NSToolbarItem.Identifier] = [.init("sessionTitle")]
        if !isCollapsed || isFloating { ids.append(.sidebarTrackingSeparator) }
        if hasPaneHeader { ids.append(.init("windowTabs")) }
        return ids
    }
    func toolbarDefaultItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] { toolbarIdentifiers }
    func toolbarAllowedItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] { [.init("sessionTitle"), .sidebarTrackingSeparator, .init("windowTabs")] }
    func toolbar(_ toolbar: NSToolbar, itemForItemIdentifier id: NSToolbarItem.Identifier, willBeInsertedIntoToolbar flag: Bool) -> NSToolbarItem? {
        if id.rawValue == "windowTabs" {
            let item = NSToolbarItem(itemIdentifier: id)
            item.label = "Windows"
            item.isBordered = false
            let host = ToolbarTabsHost()
            host.setContentHuggingPriority(.init(1), for: .horizontal)
            host.setContentCompressionResistancePriority(.init(1), for: .horizontal)
            host.translatesAutoresizingMaskIntoConstraints = false
            host.addSubview(tabs)
            tabs.translatesAutoresizingMaskIntoConstraints = false
            NSLayoutConstraint.activate([
                host.widthAnchor.constraint(greaterThanOrEqualToConstant: 85),
                host.widthAnchor.constraint(lessThanOrEqualToConstant: 10000),
                host.heightAnchor.constraint(equalToConstant: 28),
                tabs.leadingAnchor.constraint(equalTo: host.leadingAnchor),
                tabs.trailingAnchor.constraint(equalTo: host.trailingAnchor),
                tabs.topAnchor.constraint(equalTo: host.topAnchor),
                tabs.bottomAnchor.constraint(equalTo: host.bottomAnchor),
            ])
            item.view = host
            return item
        }
        if id.rawValue == "sessionTitle" {
            let item = NSToolbarItem(itemIdentifier: id)
            item.label = "Session"
            item.isBordered = false
            item.visibilityPriority = .user
            let host = ToolbarSectionHost(sidebar: self)
            let button = host.button
            button.detailFontSize = list.metrics.detail
            button.hostLabel = sessionTitle.hostLabel
            button.title = sessionTitle.title
            button.toolTip = sessionTitle.toolTip
            button.setAccessibilityLabel(sessionTitle.accessibilityLabel())
            button.theme = sessionTitle.theme
            button.isBordered = false
            button.target = self
            button.action = #selector(showSessions)
            button.cell?.lineBreakMode = .byTruncatingTail
            host.mode = toolbarSection.mode
            host.refreshSize()
            if flag { toolbarSection = host }
            item.view = host
            return item
        }
        if id == .sidebarTrackingSeparator { return NSTrackingSeparatorToolbarItem(identifier: id, splitView: splitView, dividerIndex: 0) }
        return nil
    }
    override func toggleSidebar(_ sender: Any?) {
        guard CommandScope.mainWindow.isAvailable else { return }
        if isFloating {
            isFloating = false
            isCollapsed = true
            endFloating()
            isCollapsed = false
        } else { isCollapsed.toggle() }
    }

    static func focusView(_ responder: NSResponder?) -> NSView? {
        if let editor = responder as? NSTextView, editor.isFieldEditor { return editor.delegate as? NSView }
        return responder as? NSView
    }

    private var grantingFocus = false
    static func grantFocus(in window: NSWindow?, _ action: () -> Void) {
        guard let sidebar = window?.contentViewController as? Sidebar else { return action() }
        let previous = sidebar.grantingFocus
        sidebar.grantingFocus = true
        defer { sidebar.grantingFocus = previous }
        action()
    }

    static func allowsFirstResponder(_ responder: NSResponder?, in window: NSWindow?) -> Bool {
        guard let sidebar = window?.contentViewController as? Sidebar, let target = focusView(responder),
              target.isDescendant(of: sidebar.list) || target.isDescendant(of: sidebar.tabs) else { return true }
        return sidebar.grantingFocus || sidebar.list.containsFocus
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool { CommandScope(item).isAvailable }

    @objc func focusSidebar(_ sender: Any?) {
        guard CommandScope.mainWindow.isAvailable else { return }
        if let window = view.window, !window.isKeyWindow, !background { window.makeKey() }
        if isFloating { list.leave(); return }
        if isCollapsed, let root = view.window?.contentView?.superview {
            viewDidLayout()
            root.layoutSubtreeIfNeeded()
            viewDidLayout()
            isFloating = true
            leading.isActive = false
            leading = content.leadingAnchor.constraint(equalTo: terminalHost.leadingAnchor)
            leading.isActive = true
            let outside = Outside()
            outside.dismiss = { [weak self] in self?.list.leave() }
            self.outside = outside
            splitView.addSubview(outside, positioned: .above, relativeTo: terminalHost)
            isCollapsed = false
            resignKey = NotificationCenter.default.addObserver(forName: NSWindow.didResignKeyNotification, object: view.window, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.list.leave() }
            }
        }
        Self.grantFocus(in: view.window) { list.focus() }
    }

    private func endFloating() {
        outside?.removeFromSuperview()
        outside = nil
        if let resignKey { NotificationCenter.default.removeObserver(resignKey) }
        resignKey = nil
        leading.isActive = false
        leading = content.leadingAnchor.constraint(equalTo: terminalHost.safeAreaLayoutGuide.leadingAnchor)
        leading.isActive = true
    }

    func dismissFloating() {
        guard isFloating else { return }
        isFloating = false
        endFloating()
        isCollapsed = true
    }

    override func splitViewDidResizeSubviews(_ notification: Notification) {
        super.splitViewDidResizeSubviews(notification)
        view.needsLayout = true
    }
}
