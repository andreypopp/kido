import AppKit

@MainActor final class PagePause {
    private struct Ending { let limit: DispatchWorkItem; var bodies: [() -> Void] }
    private enum State { case running, pending, marked, lingering, ending(Ending) }
    private static let markDelay: TimeInterval = 0.4
    #if KIDO_VISUAL
    static var limit: TimeInterval = 1
    #else
    private static let limit: TimeInterval = 1
    #endif
    private var state = State.running
    private var timer: DispatchWorkItem?
    private let probe: (@escaping @MainActor (Bool) -> Void) -> Void
    private let changed: () -> Void
    var shielded: Bool { if case .running = state { false } else { true } }
    var marked: Bool { switch state { case .marked, .lingering: true; case .running, .pending, .ending: false } }
    var resumable: Bool { switch state { case .pending, .marked, .lingering: true; case .running, .ending: false } }
    var ending: Bool { if case .ending = state { true } else { false } }
    var userWaits: Bool { if case .ending(let ending) = state { !ending.bodies.isEmpty } else { false } }

    // `probe` answers whether the page runs a script now.
    init(probe: @escaping (@escaping @MainActor (Bool) -> Void) -> Void, changed: @escaping () -> Void) {
        self.probe = probe
        self.changed = changed
    }

    func page(paused: Bool) {
        switch (state, paused) {
        case (.running, true), (.ending, true): endLimit(); move(.pending, then: .marked)
        case (.pending, false): move(.running)
        case (.marked, false): move(.lingering, then: .running)
        case (.lingering, true): move(.marked)
        case (.running, false), (.pending, true), (.marked, true), (.lingering, false), (.ending, false): break
        }
    }

    // WebKit still pauses the page for a moment after its inspector closed.
    func sessionEnded() {
        guard shielded else { return }
        let bodies = endLimit(), limit = DispatchWorkItem { [weak self] in self?.pageRuns() }
        move(.ending(.init(limit: limit, bodies: bodies)))
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.limit, execute: limit)
        ask(limit)
    }

    // Runs `body` once: when the page runs, at the limit, or after `close`.
    func whenRunning(_ body: @escaping () -> Void) {
        if resumable { sessionEnded() }
        guard case .ending(var ending) = state else { return body() }
        ending.bodies.append(body)
        state = .ending(ending)
    }

    // The owner is in the middle of its own close, so the bodies run in the next turn.
    func close() {
        let bodies = endLimit()
        timer?.cancel()
        state = .running
        if !bodies.isEmpty { DispatchQueue.main.async { bodies.forEach { $0() } } }
    }

    private func ask(_ limit: DispatchWorkItem) {
        guard case .ending(let ending) = state, ending.limit === limit else { return }
        probe { [weak self] runs in
            guard let self, case .ending(let ending) = state, ending.limit === limit else { return }
            if runs { pageRuns() } else { DispatchQueue.main.asyncAfter(deadline: .now() + 0.02) { [weak self] in self?.ask(limit) } }
        }
    }

    private func pageRuns() {
        let bodies = endLimit()
        move(.running)
        bodies.forEach { $0() }
    }

    @discardableResult private func endLimit() -> [() -> Void] {
        guard case .ending(let ending) = state else { return [] }
        ending.limit.cancel()
        return ending.bodies
    }

    #if KIDO_VISUAL
    func visualMark(_ marked: Bool) { move(marked ? .marked : .running) }
    #endif

    private func move(_ next: State, then later: State? = nil) {
        timer?.cancel()
        timer = later.map { later in DispatchWorkItem { [weak self] in self?.move(later) } }
        if let timer { DispatchQueue.main.asyncAfter(deadline: .now() + Self.markDelay, execute: timer) }
        state = next
        changed()
    }
}

class InputShield: NSView {
    override func resetCursorRects() { addCursorRect(bounds, cursor: .arrow) }
    override func mouseDown(with event: NSEvent) {}
    override func mouseDragged(with event: NSEvent) {}
    override func mouseUp(with event: NSEvent) {}
    override func rightMouseDown(with event: NSEvent) {}
    override func rightMouseDragged(with event: NSEvent) {}
    override func rightMouseUp(with event: NSEvent) {}
    override func otherMouseDown(with event: NSEvent) {}
    override func otherMouseDragged(with event: NSEvent) {}
    override func otherMouseUp(with event: NSEvent) {}
    override func scrollWheel(with event: NSEvent) {}
    override func magnify(with event: NSEvent) {}
    override func smartMagnify(with event: NSEvent) {}
    override func rotate(with event: NSEvent) {}
    override func swipe(with event: NSEvent) {}
    override func pressureChange(with event: NSEvent) {}
    override func quickLook(with event: NSEvent) {}
}

final class PageShield: InputShield {
    var paper: NSColor? { didSet { if paper != oldValue { needsDisplay = true } } }

    init() {
        super.init(frame: .zero)
        wantsLayer = true
        isHidden = true
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
    override var wantsUpdateLayer: Bool { true }
    override func updateLayer() { layer?.backgroundColor = paper.map(Chrome.floatingOverlay)?.cgColor }
}

final class PausedCapsule: PaneCapsule {
    enum Row { case first, second }
    private(set) var row = Row.first
    private static let leading: CGFloat = 25
    private static let minimumName: CGFloat = 40
    private static let prefix = "Paused by "
    private static let regular = NSFont.systemFont(ofSize: 13)
    private static let medium = NSFont.systemFont(ofSize: 13, weight: .medium)
    var name: String {
        didSet {
            guard name != oldValue else { return }
            describe()
            pane?.needsLayout = true
        }
    }
    private let glyph = NSImageView(image: NSImage(systemSymbolName: "pause.fill", accessibilityDescription: nil)!
        .withSymbolConfiguration(.init(pointSize: 11, weight: .regular))!)
    private let label = NSTextField(labelWithString: "")
    private let resume = IconButton("", "Resume", hoverStyle: .text)
    private let resumeWidth: CGFloat

    init(_ pane: PaneView, runtime: GhosttyRuntime, name: String, resume action: @escaping () -> Void) {
        self.name = name
        resumeWidth = Self.width("Resume", Self.medium) + 16
        super.init(runtime: runtime, radius: 12, separators: 1)
        self.pane = pane
        glyph.contentTintColor = Chrome.inkSecondary
        label.textColor = Chrome.ink
        resume.title = "Resume"
        resume.font = Self.medium
        resume.refusesFirstResponder = true
        resume.invoke = action
        for view in [glyph, label, resume] { addSubview(view) }
        setAccessibilityElement(true)
        setAccessibilityRole(.group)
        describe()
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override func mouseDown(with event: NSEvent) { pane?.onSelect() }

    private static func width(_ text: String, _ font: NSFont) -> CGFloat { ceil((text as NSString).size(withAttributes: [.font: font]).width) }

    private func describe() {
        label.toolTip = Self.prefix + name
        setAccessibilityLabel(Self.prefix + name)
        resume.toolTip = "The page runs again, and \(name)’s inspection ends."
    }

    func place(paneWidth: CGFloat, find: CGRect?) {
        let limit = max(0, paneWidth - 16), fixed = Self.leading + 13 + resumeWidth + 3
        let prefix = Self.width(Self.prefix, Self.regular), name = Self.width(self.name, Self.medium)
        let named = limit - fixed >= prefix + min(Self.minimumName, name)
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineBreakMode = .byTruncatingTail
        let text = NSMutableAttributedString(string: named ? Self.prefix : "Paused", attributes: [.font: Self.regular])
        if named { text.append(NSAttributedString(string: self.name, attributes: [.font: Self.medium])) }
        text.addAttributes([.foregroundColor: Chrome.ink, .paragraphStyle: paragraph], range: NSRange(location: 0, length: text.length))
        label.attributedStringValue = text
        let width = min(limit, fixed + (named ? prefix + name : Self.width("Paused", Self.regular)))
        frame = NSRect(x: ((paneWidth - width) / 2).rounded(), y: 8, width: width, height: 32)
        row = find.map(frame.insetBy(dx: -8, dy: 0).intersects) == true ? .second : .first
        if row == .second { frame.origin.y = 48 }
        needsLayout = true
    }

    override func layout() {
        let button = bounds.width - 3 - resumeWidth
        separatorX = [button - 4.5]
        glyph.frame = NSRect(x: 3, y: 3, width: 22, height: 26)
        let height = label.fittingSize.height
        label.frame = NSRect(x: Self.leading - PaneCapsule.labelInset, y: (bounds.height - height) / 2,
                             width: max(0, button - 13 - Self.leading) + 2 * PaneCapsule.labelInset, height: height)
        resume.frame = NSRect(x: button, y: 3, width: resumeWidth, height: 26)
        super.layout()
    }
}
