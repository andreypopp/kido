import AppKit

struct NoticeEntries {
    enum Lifetime: Equatable {
        case running(deadline: TimeInterval)
        case paused(remaining: TimeInterval)
        case program(ProgramNotice)
    }
    struct Entry: Equatable {
        let id: UUID
        let title: String
        let detail: String
        var clock: Lifetime
    }
    private(set) var entries: [Entry] = []
    private(set) var expanded = false
    var visible: [Entry] { expanded ? entries : Array(entries.suffix(3)) }
    var hiddenCount: Int { expanded ? 0 : max(0, entries.count - 3) }
    var lastOutput: Entry? {
        entries.last { if case .program(let notice) = $0.clock { !notice.failure.output.isEmpty } else { false } }
    }
    mutating func expand() { expanded = true }
    mutating func program(_ notice: ProgramNotice) -> UUID {
        let id = UUID()
        entries.append(Entry(id: id, title: notice.title, detail: notice.detail, clock: .program(notice)))
        return id
    }
    var deadline: TimeInterval? {
        entries.compactMap { if case .running(let deadline) = $0.clock { deadline } else { nil } }.min()
    }
    @discardableResult mutating func show(_ title: String, _ detail: String, duration: TimeInterval, now: TimeInterval) -> (id: UUID, evicted: UUID?) {
        expire(now: now)
        if let index = entries.firstIndex(where: { entry in
            if case .program = entry.clock { false } else { entry.title == title && entry.detail == detail }
        }) {
            switch entries[index].clock {
            case .running: entries[index].clock = .running(deadline: now + duration)
            case .paused: entries[index].clock = .paused(remaining: duration)
            case .program: break
            }
            return (entries[index].id, nil)
        }
        let id = UUID()
        entries.append(Entry(id: id, title: title, detail: detail, clock: .running(deadline: now + duration)))
        let transient = entries.indices.filter { if case .program = entries[$0].clock { false } else { true } }
        return (id, transient.count > 3 ? entries.remove(at: transient[0]).id : nil)
    }
    mutating func hover(_ id: UUID, inside: Bool, now: TimeInterval) {
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return }
        switch (entries[index].clock, inside) {
        case (.running(let deadline), true) where deadline > now: entries[index].clock = .paused(remaining: deadline - now)
        case (.paused(let remaining), false): entries[index].clock = .running(deadline: now + remaining)
        default: break
        }
    }
    mutating func dismiss(_ id: UUID) {
        entries.removeAll { $0.id == id }
        if entries.count <= 3 { expanded = false }
    }
    mutating func expire(now: TimeInterval) {
        entries.removeAll { if case .running(let deadline) = $0.clock { deadline <= now } else { false } }
        if entries.count <= 3 { expanded = false }
    }
}

final class NoticesWindow: NSWindow {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
    var shown = false

    init() {
        super.init(contentRect: .zero, styleMask: .borderless, backing: .buffered, defer: false)
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        isReleasedWhenClosed = false
        collectionBehavior = [.fullScreenAuxiliary]
        contentView = NSView()
    }
}

@MainActor final class Notices: NSView {
    private let runtime: GhosttyRuntime
    private var column: NSView?
    private var overlay: NoticesWindow?
    private var observers: [NSObjectProtocol] = []
    private var placing = false
    private var transients = NoticeEntries()
    private let more = NSButton(title: "", target: nil, action: nil)
    private var output: ProgramOutput?
    private var scrollOffset: CGFloat = 0
    var outputWindow: NSWindow? { column?.window ?? window }
    var lastOutput: UUID? { transients.lastOutput?.id }
    private var cards: [UUID: Card] = [:]
    private var config: Card?
    private var scheduled: (timer: Timer, deadline: TimeInterval)?
    private var openFile: (URL) -> Void = { NSWorkspace.shared.open($0) }
    func openConfiguration(_ url: URL) { openFile(url) }
    private var cardWidth: CGFloat { max(0, min(360, bounds.width - 32)) }
    private var shownCards: [Card] { (config.map { [$0] } ?? []) + transients.visible.reversed().compactMap { cards[$0.id] } }
    private var stackHeight: CGFloat {
        shownCards.reduce(CGFloat(32)) { $0 + $1.height(width: $1.fittedWidth(available: max(0, bounds.width - 32))) + 8 }
    }
    #if KIDO_VISUAL
    var testConfigCard: NSView? { config }
    var testCards: [NSView] { transients.entries.compactMap { cards[$0.id] } }
    var testTransients: NoticeEntries { transients }
    var testOpenFile: (URL) -> Void { get { openFile } set { openFile = newValue } }
    var testTime: TimeInterval? { didSet { stop() } }
    func testTick() { tick() }
    static func testDuration(_ detail: String, width: CGFloat) -> TimeInterval {
        Card.duration(lines: Card.lines(detail, width: Card.textWidth(width)))
    }
    #endif
    private var now: TimeInterval {
        #if KIDO_VISUAL
        if let testTime { return testTime }
        #endif
        return ProcessInfo.processInfo.systemUptime
    }
    private var animates: Bool {
        #if KIDO_VISUAL
        if testTime != nil { return false }
        #endif
        return true
    }
    init(runtime: GhosttyRuntime) {
        self.runtime = runtime
        super.init(frame: .zero)
        autoresizingMask = [.width, .height]
        wantsLayer = true
        layer?.masksToBounds = true
        more.isBordered = false
        more.font = .systemFont(ofSize: 12)
        more.target = self
        more.action = #selector(expandNotices)
        more.isHidden = true
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
    override var acceptsFirstResponder: Bool { false }

    // The cards live in a child window of the main window, above its other children, sized to the cards alone so that a
    // click anywhere else reaches the window below. `column` is the pane area that the cards are anchored in.
    func attach(column: NSView) {
        self.column = column
        let overlay = NoticesWindow()
        self.overlay = overlay
        autoresizingMask = []
        overlay.contentView?.addSubview(self)
        let center = NotificationCenter.default
        column.postsFrameChangedNotifications = true
        for name in [NSView.frameDidChangeNotification, NSView.boundsDidChangeNotification] {
            observers.append(center.addObserver(forName: name, object: column, queue: .main) { [weak self] _ in MainActor.assumeIsolated { self?.place() } })
        }
        if let window = column.window {
            observers.append(center.addObserver(forName: NSWindow.didResizeNotification, object: window, queue: .main) { [weak self] _ in MainActor.assumeIsolated { self?.place() } })
        }
        place()
    }

    func close() {
        observers.forEach(NotificationCenter.default.removeObserver)
        observers = []
        overlay?.parent?.removeChildWindow(overlay!)
        overlay?.orderOut(nil)
        overlay?.contentView = nil
        overlay?.close()
        overlay = nil
        column = nil
    }

    func place() {
        guard !placing, let column, let overlay, let main = column.window else { return }
        placing = true
        defer { placing = false }
        let area = main.convertToScreen(column.convert(column.bounds, to: nil))
        if frame.size != area.size { setFrameSize(area.size) }
        layoutSubtreeIfNeeded()
        let cards = subviews.filter { !$0.isHidden }.reduce(CGRect.null) { $0.union($1.frame.intersection(bounds)) }
        let open = !cards.isNull && !main.isMiniaturized
        overlay.shown = open
        guard open else {
            overlay.parent?.removeChildWindow(overlay)
            return overlay.orderOut(nil)
        }
        let margin = ceil(2 * Chrome.floatShadow.blur + PaneCapsule.floatShadowOffset)
        overlay.setFrame(cards.offsetBy(dx: area.minX, dy: area.minY).insetBy(dx: -margin, dy: -margin), display: false)
        setFrameOrigin(NSPoint(x: margin - cards.minX, y: margin - cards.minY))
        if overlay.parent !== main { main.addChildWindow(overlay, ordered: .above) }
        if main.isVisible { overlay.orderFront(nil) }
    }

    func raise() {
        #if KIDO_VISUAL
        testRaises += 1
        #endif
        guard let overlay, overlay.shown, overlay.parent?.isVisible == true else { return }
        overlay.orderFront(nil)
    }

    func updateWindowAppearance(_ appearance: NSAppearance?) { overlay?.appearance = appearance }

    #if KIDO_VISUAL
    var testWindow: NoticesWindow? { overlay }
    var testRaises = 0
    // The cards back in the pane area's own view while `body` runs, as snapshots of a window without floats have them.
    func visualInline<T>(_ body: () throws -> T) rethrows -> T {
        guard let column, let overlay, overlay.shown else { return try body() }
        let frame = self.frame
        column.addSubview(self)
        setFrameOrigin(.zero)
        defer {
            overlay.contentView?.addSubview(self)
            self.frame = frame
        }
        return try body()
    }
    #endif

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard !isHidden else { return nil }
        for card in subviews.reversed() {
            if let hit = card.hitTest(convert(point, from: superview)) { return hit }
        }
        return nil
    }
    func show(_ title: String, _ detail: String) {
        let instant = now
        transients.expire(now: instant)
        let existing = transients.entries.first { $0.title == title && $0.detail == detail }.flatMap { cards[$0.id] }
        let card = existing ?? Card(runtime: runtime, title: title, detail: detail, kind: .transient)
        let shown = transients.show(title, detail, duration: Card.duration(lines: card.lineCount(width: cardWidth)), now: instant)
        if let evicted = shown.evicted { cards.removeValue(forKey: evicted)?.removeFromSuperview() }
        if cards[shown.id] == nil {
            card.dismiss = { [weak self] in self?.dismiss(shown.id) }
            card.hover = { [weak self] inside in
                guard let self else { return }
                transients.hover(shown.id, inside: inside, now: now)
                arm()
            }
            cards[shown.id] = card
            addSubview(card)
            announce(card)
            card.alphaValue = animates ? 0 : 1
        }
        refresh()
    }
    func showProgram(_ notice: ProgramNotice) {
        let id = transients.program(notice)
        let card = Card(runtime: runtime, title: notice.title, detail: notice.detail, kind: .program(output: !notice.failure.output.isEmpty))
        card.dismiss = { [weak self] in self?.dismiss(id) }
        card.open = { [weak self] in self?.showOutput(id) }
        cards[id] = card
        addSubview(card)
        announce(card)
        refresh()
    }
    func showOutput(_ id: UUID) {
        guard output == nil, let parent = outputWindow, parent.attachedSheet == nil,
              let entry = transients.entries.first(where: { $0.id == id }), case .program(let notice) = entry.clock,
              !notice.failure.output.isEmpty else { return }
        let sheet = ProgramOutput(notice) { [weak self] in
            self?.output = nil
            self?.dismiss(id)
        }
        output = sheet
        sheet.present(on: parent)
    }
    @objc private func expandNotices() { transients.expand(); refresh() }

    func showConfig() {
        let error = runtime.visibleConfigError
        guard config?.identity != error else { return }
        if let error {
            config?.removeFromSuperview()
            let card = Card(runtime: runtime, title: runtime.abbreviate(error.path) + " has an error", detail: error.problem.detail,
                            kind: .config(error))
            card.dismiss = { [weak runtime] in runtime?.dismissConfigError() }
            card.open = { [weak self] in self?.openFile(URL(fileURLWithPath: error.path)) }
            config = card
            addSubview(card)
            announce(card)
        } else {
            config?.removeFromSuperview()
            config = nil
        }
        needsLayout = true
        layoutSubtreeIfNeeded()
    }
    func updateAppearance() {
        for card in subviews { card.needsLayout = true; card.needsDisplay = true }
    }
    func stop() { scheduled?.timer.invalidate(); scheduled = nil }
    func dismiss(_ id: UUID) {
        transients.dismiss(id)
        refresh()
    }
    private func refresh() {
        if !transients.expanded { scrollOffset = 0 }
        let live = Set(transients.entries.map(\.id))
        for id in Array(cards.keys) where !live.contains(id) {
            guard let card = cards.removeValue(forKey: id) else { continue }
            if animates {
                NSAnimationContext.runAnimationGroup { context in
                    context.duration = 0.2
                    card.animator().alphaValue = 0
                } completionHandler: {
                    MainActor.assumeIsolated { card.removeFromSuperview() }
                }
            } else { card.removeFromSuperview() }
        }
        needsLayout = true
        layoutSubtreeIfNeeded()
    }
    private func announce(_ card: Card) {
        NSAccessibility.post(element: card, notification: .announcementRequested,
                             userInfo: [.announcement: card.title + ". " + card.detail,
                                        .priority: NSAccessibilityPriorityLevel.medium.rawValue])
    }
    private func arm() {
        #if KIDO_VISUAL
        if testTime != nil { return }
        #endif
        let deadline = transients.deadline
        guard deadline != scheduled?.deadline else { return }
        stop()
        guard let deadline else { return }
        let timer = Timer(timeInterval: max(0, deadline - now), target: self, selector: #selector(tick), userInfo: nil, repeats: false)
        scheduled = (timer, deadline)
        RunLoop.main.add(timer, forMode: .common)
    }
    @objc private func tick() {
        stop()
        transients.expire(now: now)
        refresh()
    }
    override func layout() {
        super.layout()
        let width = cardWidth
        var y: CGFloat = 16 - scrollOffset
        let moves = !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        let visible = Set(transients.visible.map(\.id))
        for (id, card) in cards { card.isHidden = !visible.contains(id) }
        let ordered = shownCards
        scrollOffset = min(scrollOffset, max(0, stackHeight - bounds.height))
        y = 16 - scrollOffset
        for card in ordered {
            let width = card.fittedWidth(available: max(0, bounds.width - 32))
            let height = card.height(width: width)
            let frame = NSRect(x: bounds.width - 16 - width, y: y, width: width, height: height)
            let entering = card.alphaValue == 0
            if entering { card.frame = moves ? frame.offsetBy(dx: 0, dy: -8) : frame }
            if animates && (entering || card.frame != frame) {
                NSAnimationContext.runAnimationGroup { context in
                    context.duration = 0.15
                    context.timingFunction = CAMediaTimingFunction(name: .easeOut)
                    if moves { card.animator().frame = frame }
                    else { card.frame = frame }
                    card.animator().alphaValue = 1
                }
            } else { card.frame = frame; card.alphaValue = 1 }
            card.layoutSubtreeIfNeeded()
            y += height + 8
        }
        more.title = "\(transients.hiddenCount) more"
        more.isHidden = transients.hiddenCount == 0
        if more.isHidden { more.removeFromSuperview() }
        else if more.superview == nil { addSubview(more) }
        more.frame = NSRect(x: bounds.width - 16 - width, y: y, width: width, height: 22)
        if let window {
            let point = convert(window.mouseLocationOutsideOfEventStream, from: nil)
            for entry in transients.entries {
                transients.hover(entry.id, inside: cards[entry.id]?.frame.contains(point) == true, now: now)
            }
        }
        arm()
        place()
    }
    override func scrollWheel(with event: NSEvent) {
        guard stackHeight > bounds.height else { return }
        scrollOffset = min(stackHeight - bounds.height, max(0, scrollOffset - event.scrollingDeltaY))
        needsLayout = true
    }

    private final class Card: PaneCapsule {
        enum Kind { case transient, config(ConfigError), program(output: Bool) }
        private let kind: Kind
        let title: String
        let detail: String
        private var measurement: (width: CGFloat, lines: Int)?
        private static let textLeading: CGFloat = 26
        private static let textTrailing: CGFloat = 12
        private let close = IconButton("xmark", "Dismiss", size: 8, hoverStyle: .close)
        private let openButton = NSButton(title: "Open config", target: nil, action: nil)
        var dismiss: () -> Void = {}
        var open: () -> Void = {}
        var hover: (Bool) -> Void = { _ in }
        var identity: ConfigError? { if case .config(let error) = kind { error } else { nil } }
        private var persistent: Bool { if case .transient = kind { false } else { true } }
        private var program: Bool { if case .program = kind { true } else { false } }
        private var programTextWidth: CGFloat { bounds.width - 14 - 36 - (openButton.isHidden ? 0 : 104) }
        override var acceptsFirstResponder: Bool { false }
        override var isFlipped: Bool { true }
        override var wantsUpdateLayer: Bool { false }
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
        init(runtime: GhosttyRuntime, title: String, detail: String, kind: Kind) {
            self.kind = kind
            self.title = title
            self.detail = detail
            super.init(runtime: runtime, radius: 12, shadowStyle: .float)
            setAccessibilityElement(true)
            setAccessibilityRole(.group)
            setAccessibilityLabel(title + ". " + detail)
            if persistent {
                if case .program(let output) = kind { openButton.title = "Show Output"; openButton.isHidden = !output }
                close.refusesFirstResponder = true
                close.toolTip = nil
                close.invoke = { [weak self] in self?.dismiss() }
                openButton.bezelStyle = .rounded
                openButton.controlSize = .small
                openButton.font = .systemFont(ofSize: 11)
                openButton.refusesFirstResponder = true
                openButton.target = self
                openButton.action = #selector(openConfig)
                addSubview(close)
                addSubview(openButton)
            }
            addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
        }
        required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
        private static func text(_ value: String) -> NSAttributedString {
            let paragraph = NSMutableParagraphStyle()
            paragraph.minimumLineHeight = 16
            paragraph.maximumLineHeight = 16
            paragraph.lineBreakMode = .byWordWrapping
            return NSAttributedString(string: value, attributes: [.font: NSFont.systemFont(ofSize: 12), .foregroundColor: Chrome.inkSecondary, .paragraphStyle: paragraph])
        }
        static func lines(_ value: String, width: CGFloat) -> Int {
            let height = text(value).boundingRect(with: NSSize(width: max(1, width), height: .greatestFiniteMagnitude), options: [.usesLineFragmentOrigin, .usesFontLeading]).height
            return max(1, Int(ceil(height / 16)))
        }
        static func textWidth(_ width: CGFloat, close: Bool = false) -> CGFloat { max(1, width - textLeading - textTrailing - (close ? 18 : 0)) }
        static func duration(lines: Int) -> TimeInterval { lines >= 3 ? 8 : 5 }
        func lineCount(width: CGFloat) -> Int {
            if let measurement, measurement.width == width { return measurement.lines }
            let lines = Self.lines(detail, width: Self.textWidth(width))
            measurement = (width, lines)
            return lines
        }
        func fittedWidth(available: CGFloat) -> CGFloat {
            guard program else { return min(360, available) }
            let text = max((title as NSString).size(withAttributes: [.font: NSFont.systemFont(ofSize: 13, weight: .semibold)]).width,
                           (detail as NSString).size(withAttributes: [.font: NSFont.systemFont(ofSize: 12)]).width)
            return min(420, available, ceil(text + 14 + 36 + (openButton.isHidden ? 0 : 104)))
        }
        func height(width: CGFloat) -> CGFloat { program ? 54 : 9 + 16 + 2 + CGFloat(persistent ? 1 : min(5, lineCount(width: width))) * 16 + (persistent ? 41 : 10) }
        private var titleRect: NSRect { NSRect(x: program ? 14 : Self.textLeading, y: 9, width: program ? programTextWidth : Self.textWidth(bounds.width, close: persistent), height: 16) }
        private var detailRect: NSRect { NSRect(x: program ? 14 : Self.textLeading, y: 27, width: program ? programTextWidth : Self.textWidth(bounds.width), height: program ? 17 : bounds.height - 27 - (persistent ? 41 : 10)) }
        override func layout() {
            super.layout()
            close.frame = NSRect(x: bounds.width - 24, y: program ? (bounds.height - 16) / 2 : 8, width: 16, height: 16)
            openButton.frame = NSRect(x: bounds.width - (program ? 128 : 104), y: program ? (bounds.height - 22) / 2 : bounds.height - 32, width: 94, height: 22)
        }
        override func draw(_ dirtyRect: NSRect) {
            effectiveAppearance.performAsCurrentDrawingAppearance {
                if !program {
                    Chrome.statusError.setFill()
                    NSBezierPath(ovalIn: NSRect(x: 12, y: 14, width: 6, height: 6)).fill()
                }
                let paragraph = NSMutableParagraphStyle()
                paragraph.lineBreakMode = .byTruncatingTail
                (title as NSString).draw(in: titleRect, withAttributes: [.font: NSFont.systemFont(ofSize: program ? 13 : 12, weight: .semibold),
                                                                       .foregroundColor: Chrome.ink, .paragraphStyle: paragraph])
                Self.text(detail).draw(with: detailRect, options: [.usesLineFragmentOrigin, .usesFontLeading, .truncatesLastVisibleLine])
            }
        }
        override func accessibilityChildren() -> [Any]? {
            let texts: [Any] = [(title, titleRect), (detail, detailRect)].map { text, frame in
                let element = NSAccessibilityElement()
                element.setAccessibilityRole(.staticText)
                element.setAccessibilityParent(self)
                element.setAccessibilityFrameInParentSpace(frame)
                element.setAccessibilityLabel(text)
                return element
            }
            return texts + (persistent ? [close, openButton].filter { !$0.isHidden } : [])
        }
        override func hitTest(_ point: NSPoint) -> NSView? {
            let local = convert(point, from: superview)
            guard bounds.contains(local) else { return nil }
            if persistent {
                for button in [close as NSView, openButton] where !button.isHidden && button.frame.contains(local) { return button }
            }
            return self
        }
        override func mouseDown(with event: NSEvent) { if !persistent { dismiss() } }
        override func mouseEntered(with event: NSEvent) { hover(true) }
        override func mouseExited(with event: NSEvent) { hover(false) }
        @objc private func openConfig() { open() }
    }
}
