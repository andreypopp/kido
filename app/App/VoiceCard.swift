import AppKit
import SidebarFeed
import VoiceLive

final class VoiceCard: NSPanel {
    struct Request: Equatable {
        let id: VoiceSession.Running.ID
        let label, text: String
    }

    struct Content: Equatable {
        enum Status: Equatable { case live, busy(String), paused }

        /// Under the head.
        enum Line: Equatable {
            case problem(String), remote

            var look: (text: String, ink: NSColor) {
                switch self {
                case .problem(let text): (text, Chrome.errorText)
                case .remote: (VoiceController.onlyLocal + ".", Chrome.inkSecondary)
                }
            }
        }

        static let shownRequests = 4
        let status: Status
        /// Beside what takes the words, or without it.
        let quiet: String?
        /// What takes the words.
        let taker: String?
        let note: String?
        var time: String
        let you, voice: String
        let newest: Caption.Speaker?
        let line: Line?
        let requests: [Request]
        let more: Int
        let muted: Bool
        var speaks: Bool

        @MainActor init(_ session: VoiceSession, target: VoiceTarget) {
            status = switch session.state {
            case .closing, .ended: .busy("Closing")
            case _ where target == .remote: .paused
            case .idle, .connecting(.first), .connecting(.afterPause): .busy("Connecting")
            case .connecting(.afterLoss): .busy("Reconnecting")
            case .connecting(.afterExpiry): .busy("New session")
            case .paused: .paused
            case .live: .live
            }
            (quiet, taker, note) = switch target {
            case .noPane: (nil, nil, "No pane in focus")
            case .remote: (nil, nil, "Remote session")
            case .pane(let pane, .nobody): (pane.title, nil, "· takes no requests")
            case .pane(let pane, .agent): (pane.row, pane.title, "· no spoken replies")
            case .pane(let pane, .app): (pane.row, pane.title, nil)
            }
            time = session.state == .live || session.elapsed > 0 ? Self.time(session.elapsed) : ""
            func last(_ speaker: Caption.Speaker) -> String { session.captions.last { $0.speaker == speaker }?.text ?? "" }
            (you, voice, newest) = (last(.user), last(.voice), target == .remote ? nil : session.captions.last?.speaker)
            line = target == .remote ? .remote : session.problem.map(Line.problem)
            requests = session.running.prefix(Self.shownRequests).map { .init(id: $0.id, label: $0.focus.label, text: $0.text) }
            more = max(0, session.running.count - Self.shownRequests)
            muted = session.muted
            speaks = session.speaking == .voice || session.speaking == .both
        }

        static func time(_ seconds: Int) -> String {
            let rest = String(format: "%02d", seconds % 60)
            return seconds < 3600 ? "\(seconds / 60):\(rest)" : String(format: "%d:%02d:", seconds / 3600, seconds / 60 % 60) + rest
        }

        /// The longest end of the text that fits, from the start of a word.
        static func tail(_ text: String, fits: (String) -> Bool) -> String {
            let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if fits(text) { return text }
            var words: [String.Index] = []
            text.enumerateSubstrings(in: text.startIndex..., options: [.byWords, .substringNotRequired]) { _, range, _, _ in words.append(range.lowerBound) }
            // A single word can be too long.
            for starts in [words, Array(text.indices)] {
                var (low, high) = (0, starts.count)
                while low < high {
                    let middle = (low + high) / 2
                    if fits("…" + text[starts[middle]...]) { high = middle } else { low = middle + 1 }
                }
                if low < starts.count { return "…" + text[starts[low]...] }
            }
            return "…"
        }
    }

    private enum Side {
        case microphone(muted: Bool)
        case voice(Voice)
        enum Voice { case silent, speaking, silenced }

        enum Fill { case never, hovered, always }
        var look: (symbol: String, glyph: NSColor, bars: NSColor, fill: Fill) {
            switch self {
            case .microphone(muted: false): ("mic.fill", Chrome.ink, Chrome.ink, .hovered)
            case .microphone(muted: true): ("mic.slash.fill", Chrome.inkSecondary, Chrome.quietMeter(Chrome.inkSecondary), .always)
            case .voice(.silent): ("speaker.wave.2.fill", Chrome.inkTertiary, Chrome.quietMeter(Chrome.inkSecondary), .never)
            case .voice(.speaking): ("speaker.wave.2.fill", Chrome.linkText, Chrome.linkText, .hovered)
            case .voice(.silenced): ("speaker.slash.fill", Chrome.ink, Chrome.quietMeter(Chrome.ink), .never)
            }
        }
        @MainActor var words: (name: String, value: String, tip: String) {
            let (mute, silence) = (VoiceCard.shortcut(VoiceController.keys.mute), VoiceCard.shortcut(VoiceController.keys.silence))
            return switch self {
            case .microphone(muted: false): ("Microphone", "On", "Mute \(mute)")
            case .microphone(muted: true): ("Microphone", "Muted", "Unmute \(mute)")
            case .voice(.silent): ("Voice", "Silent", "Silence \(silence)")
            case .voice(.speaking): ("Voice", "Speaking", "Silence \(silence)")
            case .voice(.silenced): ("Voice", "Silenced", "Silenced until you speak or a result arrives")
            }
        }
    }

    /// A level of -60 dBFS is a dot.
    private final class Meter: ActionButton {
        static let size = NSSize(width: 40, height: 26)
        private var side: Side?
        private var heights: [CGFloat] = []
        private var hovered = false { didSet { needsDisplay = true } }
        var press: (NSEvent) -> Void = { _ in }

        override init() {
            super.init()
            refusesFirstResponder = true
            addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
        }
        required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

        func show(_ side: Side, _ levels: [Double]) {
            let words = side.words
            if self.side?.words.value != words.value {
                self.side = side
                setAccessibilityLabel(words.name)
                setAccessibilityValue(words.value)
                toolTip = words.tip
                setAccessibilityHelp(toolTip)
                needsDisplay = true
            }
            let heights = levels.map { (2 + 12 * CGFloat($0 + 60) / 60).rounded() }
            if self.heights != heights { self.heights = heights; needsDisplay = true }
        }

        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
        override func mouseDown(with event: NSEvent) { press(event) }
        override func mouseDragged(with event: NSEvent) { press(event) }
        override func mouseUp(with event: NSEvent) { press(event) }
        override func mouseEntered(with event: NSEvent) { hovered = true }
        override func mouseExited(with event: NSEvent) { hovered = false }
        override func viewDidHide() { super.viewDidHide(); hovered = false }
        override func viewDidChangeEffectiveAppearance() { super.viewDidChangeEffectiveAppearance(); needsDisplay = true }

        override func draw(_ dirtyRect: NSRect) {
            guard let look = side?.look else { return }
            effectiveAppearance.performAsCurrentDrawingAppearance {
                if look.fill == .always || look.fill == .hovered && hovered {
                    Chrome.iconHover.setFill()
                    NSBezierPath(roundedRect: bounds, xRadius: 8, yRadius: 8).fill()
                }
                if let glyph = VoiceCard.glyph(look.symbol, look.glyph) {
                    let size = glyph.size
                    glyph.draw(in: NSRect(x: 11 - size.width / 2, y: 13 - size.height / 2, width: size.width, height: size.height),
                               from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
                }
                look.bars.setFill()
                for (index, height) in heights.enumerated() {
                    NSBezierPath(roundedRect: NSRect(x: 22 + CGFloat(index) * 4, y: 13 - height / 2, width: 2, height: height), xRadius: 1, yRadius: 1).fill()
                }
            }
        }
    }

    private final class Flipped: NSView {
        override var isFlipped: Bool { true }
    }

    static let width: CGFloat = 368
    private static let (left, right): (CGFloat, CGFloat) = (12, 356)
    private static let line: CGFloat = 16
    /// The label column and its gap.
    private static let speech = NSRect(x: 60, y: 0, width: right - 60, height: 0)

    private let card: PaneCapsule
    /// The shadow of a flipped capsule falls upward.
    private let body = Flipped()
    private let microphone = Meter(), voice = Meter()
    private let spinner = NSProgressIndicator()
    private let pause = NSImageView()
    private let word = NSTextField(labelWithString: ""), name = NSTextField(labelWithString: ""), note = NSTextField(labelWithString: "")
    private let time = NSTextField(labelWithString: ""), problem = NSTextField(wrappingLabelWithString: "")
    private let names = [NSTextField(labelWithAttributedString: text("You", 11)), NSTextField(labelWithAttributedString: text("Voice", 11))]
    private let speeches = [NSTextField(wrappingLabelWithString: ""), NSTextField(wrappingLabelWithString: "")]
    private let stopButton: IconButton
    private let rule = NSBox()
    private var rows: [NSView] = []
    private let levels: () -> VoiceLevels
    private let unlisten: (VoiceSession.Running.ID) -> Void
    private var content: Content?
    private var pressed: NSEvent?
    private(set) var timer: Timer?
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
    /// AppKit would move the margin of the shadow out of the menu bar, and the card with it.
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }

    init(runtime: GhosttyRuntime, levels: @escaping () -> VoiceLevels, mute: @escaping () -> Void, silence: @escaping () -> Void, stop: @escaping () -> Void,
         unlisten: @escaping (VoiceSession.Running.ID) -> Void) {
        (self.levels, self.unlisten) = (levels, unlisten)
        card = PaneCapsule(runtime: runtime, radius: 12, shadowStyle: .float)
        stopButton = IconButton("stop.fill", "Stop \(Self.shortcut(VoiceController.keys.toggle))", size: 11)
        super.init(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        level = .floating
        hidesOnDeactivate = false
        isReleasedWhenClosed = false
        isMovableByWindowBackground = true
        allowsToolTipsWhenApplicationIsInactive = true
        isExcludedFromWindowsMenu = true
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        contentView = NSView()
        contentView?.addSubview(card)
        card.addSubview(body)

        microphone.invoke = mute
        voice.invoke = { [weak self] in if self?.content?.speaks == true { silence() } }
        for meter in [microphone, voice] { meter.press = { [weak self, weak meter] in self?.press($0, meter?.invoke) } }
        stopButton.refusesFirstResponder = true
        stopButton.invoke = stop
        stopButton.press = { [weak self] in self?.press($0, stop) }
        stopButton.setAccessibilityLabel("Stop voice chat")
        spinner.style = .spinning
        spinner.controlSize = .small
        pause.image = NSImage(systemSymbolName: "pause.fill", accessibilityDescription: nil)?.withSymbolConfiguration(.init(pointSize: 11, weight: .regular))
        pause.contentTintColor = Chrome.inkSecondary
        for (label, lines) in zip([problem] + speeches, [2, 2, 3]) {
            label.isSelectable = false
            label.maximumNumberOfLines = lines
        }
        problem.cell?.truncatesLastVisibleLine = true
        rule.boxType = .custom
        rule.borderWidth = 0
        rule.fillColor = Chrome.hairline
        for view in [microphone, voice, spinner, pause, word, name, note, time, stopButton, problem, rule] + names + speeches { body.addSubview(view) }
        microphone.frame = NSRect(origin: NSPoint(x: 6, y: 6), size: Meter.size)
        voice.frame = NSRect(origin: NSPoint(x: 48, y: 6), size: Meter.size)
        spinner.frame = NSRect(x: 13, y: 13, width: 12, height: 12)
        pause.frame = NSRect(x: 13, y: 11, width: 16, height: 16)
        stopButton.frame = NSRect(x: 339, y: 6, width: 26, height: 26)

        let center = NSWorkspace.shared.notificationCenter
        center.addObserver(self, selector: #selector(runMeters), name: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(runMeters), name: NSWindow.didChangeOcclusionStateNotification, object: self)
        NotificationCenter.default.addObserver(self, selector: #selector(screensChanged), name: NSApplication.didChangeScreenParametersNotification, object: nil)
        updateAppearance()
        if let screen = NSScreen.main?.visibleFrame {
            setFrameTopLeftPoint(NSPoint(x: screen.maxX - 16 - Self.width - PaneCapsule.floatMargin, y: screen.maxY - 16 + PaneCapsule.floatMargin))
        }
    }

    @objc private func screensChanged() {
        let margin = PaneCapsule.floatMargin, shown = frame.insetBy(dx: margin, dy: margin)
        setFrameOrigin(Self.kept(shown, in: NSScreen.screens.map(\.visibleFrame)).insetBy(dx: -margin, dy: -margin).origin)
    }

    /// The smallest move into one of the areas.
    static func kept(_ rect: NSRect, in areas: [NSRect]) -> NSRect {
        areas.map { area in
            NSRect(origin: NSPoint(x: min(max(rect.minX, area.minX), area.maxX - rect.width), y: min(max(rect.minY, area.minY), area.maxY - rect.height)), size: rect.size)
        }.min { hypot($0.minX - rect.minX, $0.minY - rect.minY) < hypot($1.minX - rect.minX, $1.minY - rect.minY) } ?? rect
    }

    override func close() {
        timer?.invalidate()
        timer = nil
        super.close()
    }

    func updateAppearance() {
        appearance = NSAppearance(named: card.runtime.background.isDark ? .darkAqua : .aqua)
        card.needsLayout = true
        card.needsDisplay = true
    }

    func show(_ content: Content) {
        guard content != self.content else { return }
        let first = self.content == nil, requests = self.content?.requests, more = self.content?.more
        self.content = content
        showHead(content)
        let bottom = showSpeeches(content)
        if content.requests != requests || content.more != more { makeRows(content) }
        rule.isHidden = rows.isEmpty
        rule.frame = NSRect(x: 0, y: bottom + 8, width: Self.width, height: 0.5)
        var y = bottom + 8.5
        for row in rows {
            row.setFrameOrigin(NSPoint(x: 0, y: y + 6))
            y = row.frame.maxY
        }
        place(height: (rows.isEmpty ? bottom : y) + 10)
        readLevels()
        runMeters()
        if first, !background { orderFrontRegardless() }
    }

    private func place(height: CGFloat) {
        let margin = PaneCapsule.floatMargin
        let size = NSSize(width: Self.width + 2 * margin, height: height + 2 * margin)
        if frame.size != size { setFrame(NSRect(origin: NSPoint(x: frame.minX, y: frame.maxY - size.height), size: size), display: true) }
        card.frame = NSRect(x: margin, y: margin, width: Self.width, height: height)
        body.frame = card.bounds
    }

    private func showHead(_ content: Content) {
        let live = content.status == .live
        for meter in [microphone, voice] { meter.isHidden = !live }
        pause.isHidden = content.status != .paused
        let text = switch content.status { case .live: ""; case .busy(let text): text; case .paused: "Paused" }
        if case .busy = content.status { spinner.isHidden = false; spinner.startAnimation(nil) } else { spinner.isHidden = true; spinner.stopAnimation(nil) }
        word.attributedStringValue = Self.text(text, 11)
        word.frame = Self.frame(x: content.status == .paused ? 34 : 30, width: 80)

        time.attributedStringValue = Self.text(content.time, 11, time: true)
        let timeWidth = Self.timeWidth(content.time)
        time.frame = Self.frame(x: 337 - timeWidth, width: timeWidth)

        let label = NSMutableAttributedString()
        if let quiet = content.quiet { label.append(Self.text(quiet + (content.taker == nil ? "" : " "), 12)) }
        if let taker = content.taker { label.append(Self.text(taker, 12, Chrome.ink, .medium)) }
        name.attributedStringValue = label
        note.attributedStringValue = Self.text(content.note ?? "", 11)
        let end = time.frame.minX - 14, noteWidth = Self.width(note.attributedStringValue)
        let gap: CGFloat = content.note == nil || label.length == 0 ? 0 : 4
        let nameWidth = max(0, min(Self.width(label), end - 110 - noteWidth - gap))
        name.frame = Self.frame(x: 110, width: nameWidth)
        note.frame = Self.frame(x: 110 + nameWidth + gap, width: noteWidth)
    }

    /// Returns the end of the speeches.
    private func showSpeeches(_ content: Content) -> CGFloat {
        var y: CGFloat = 38
        problem.isHidden = content.line == nil
        if let (text, ink) = content.line?.look {
            problem.attributedStringValue = Self.text(text, 12, ink, wraps: true)
            let height = Self.line * CGFloat(min(2, Self.lines(problem.attributedStringValue, Self.right - Self.left)))
            problem.frame = NSRect(x: Self.left - PaneCapsule.labelInset, y: y - 2, width: Self.right - Self.left + 2 * PaneCapsule.labelInset, height: height)
            y += height + 4
        }
        for (index, (speaker, speech, lines)) in [(Caption.Speaker.user, content.you, 2), (.voice, content.voice, 3)].enumerated() {
            let color = content.newest == speaker ? Chrome.ink : Chrome.inkSecondary
            names[index].frame = NSRect(x: Self.left - PaneCapsule.labelInset, y: y, width: 44, height: Self.line)
            speeches[index].attributedStringValue = Self.text(Content.tail(String(speech.suffix(600))) {
                Self.lines(Self.text($0, 12, wraps: true), Self.speech.width) <= lines
            }, 12, color, wraps: true)
            let height = Self.line * CGFloat(lines)
            speeches[index].frame = NSRect(x: Self.speech.minX - PaneCapsule.labelInset, y: y, width: Self.speech.width + 2 * PaneCapsule.labelInset, height: height)
            y += height + 4
        }
        return y - 4
    }

    private func makeRows(_ content: Content) {
        rows.forEach { $0.removeFromSuperview() }
        rows = content.requests.map(row)
        if content.more > 0 {
            let label = NSTextField(labelWithAttributedString: Self.text("\(content.more) more", 11))
            label.frame = NSRect(x: Self.left - PaneCapsule.labelInset, y: 0, width: 200, height: Self.line)
            let row = NSView(frame: NSRect(x: 0, y: 0, width: Self.width, height: Self.line))
            row.addSubview(label)
            rows.append(row)
        }
        rows.forEach(body.addSubview)
    }

    private func row(_ request: Request) -> NSView {
        let row = Flipped(frame: NSRect(x: 0, y: 0, width: Self.width, height: 2 * Self.line))
        let end = IconButton("xmark", "The voice says no result of this request. The work goes on.", hoverStyle: .text)
        end.attributedTitle = Self.text("Stop listening", 11, Chrome.linkText, .medium)
        end.setAccessibilityLabel("Stop listening")
        end.setAccessibilityHelp(end.toolTip)
        end.refusesFirstResponder = true
        end.invoke = { [unlisten] in unlisten(request.id) }
        end.press = { [weak self, weak end] in self?.press($0, end?.invoke) }
        let width = Self.width(end.attributedTitle) + 4
        end.frame = NSRect(x: Self.right + 4 - width, y: 0, width: width, height: Self.line)
        let label = NSTextField(labelWithAttributedString: Self.text(request.label, 11))
        label.frame = NSRect(x: Self.left - PaneCapsule.labelInset, y: 0, width: end.frame.minX - 8 - Self.left, height: Self.line)
        let text = NSTextField(labelWithAttributedString: Self.text(request.text.replacingOccurrences(of: "\n", with: " "), 12, Chrome.ink))
        text.frame = NSRect(x: Self.left - PaneCapsule.labelInset, y: Self.line, width: Self.right - Self.left + 2 * PaneCapsule.labelInset, height: Self.line)
        text.toolTip = request.text
        for view in [label, text, end] { row.addSubview(view) }
        return row
    }

    // MARK: - The meters

    @objc private func runMeters() {
        guard content?.status == .live, isVisible, occlusionState.contains(.visible) else {
            timer?.invalidate()
            return timer = nil
        }
        let interval = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? 0.25 : 0.08
        guard timer?.timeInterval != interval else { return }
        timer?.invalidate()
        let timer = Timer(timeInterval: interval, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.readLevels() } }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    private func readLevels() {
        guard let content, content.status == .live else { return }
        let levels = levels()
        microphone.show(.microphone(muted: content.muted), levels.input)
        voice.show(.voice(levels.silenced ? .silenced : content.speaks ? .speaking : .silent), levels.output)
    }

    /// A drag that begins on a control moves the card.
    private func press(_ event: NSEvent, _ click: (() -> Void)?) {
        switch event.type {
        case .leftMouseDown: pressed = event
        case .leftMouseDragged:
            guard let down = pressed, hypot(event.locationInWindow.x - down.locationInWindow.x, event.locationInWindow.y - down.locationInWindow.y) > 3 else { return }
            pressed = nil
            performDrag(with: down)
        case .leftMouseUp:
            guard pressed != nil else { return }
            pressed = nil
            click?()
        default: break
        }
    }

    // MARK: - Text

    private static func shortcut(_ key: String) -> String { "(⌥⌘\(key.uppercased()))" }

    private static func glyph(_ symbol: String, _ ink: NSColor) -> NSImage? {
        NSImage(systemSymbolName: symbol, accessibilityDescription: nil)?.withSymbolConfiguration(.init(pointSize: 13, weight: .regular)).map { image in
            NSImage(size: image.size, flipped: false) { rect in
                image.draw(in: rect)
                ink.setFill()
                rect.fill(using: .sourceIn)
                return true
            }
        }
    }

    /// A line of the head.
    private static func frame(x: CGFloat, width: CGFloat) -> NSRect {
        NSRect(x: x - PaneCapsule.labelInset, y: 11, width: width + 2 * PaneCapsule.labelInset, height: line)
    }

    private static func text(_ text: String, _ size: CGFloat, _ color: NSColor = Chrome.inkSecondary, _ weight: NSFont.Weight = .regular, wraps: Bool = false, time: Bool = false) -> NSAttributedString {
        let paragraph = NSMutableParagraphStyle()
        (paragraph.minimumLineHeight, paragraph.maximumLineHeight) = (line, line)
        paragraph.lineBreakMode = wraps ? .byWordWrapping : .byTruncatingTail
        if time { paragraph.alignment = .right }
        return NSAttributedString(string: text, attributes: [.font: time ? NSFont.monospacedDigitSystemFont(ofSize: size, weight: weight) : .systemFont(ofSize: size, weight: weight), .foregroundColor: color, .baselineOffset: 1, .paragraphStyle: paragraph])
    }

    static func timeWidth(_ time: String) -> CGFloat {
        [time, time.count > 5 ? "0:00:00" : "00:00"].map { width(text($0, 11, time: true)) }.max() ?? 0
    }

    private static func width(_ text: NSAttributedString) -> CGFloat { ceil(text.size().width) }

    private static func lines(_ text: NSAttributedString, _ width: CGFloat) -> Int {
        Int((text.boundingRect(with: NSSize(width: width, height: .greatestFiniteMagnitude), options: [.usesLineFragmentOrigin, .usesFontLeading]).height / line).rounded())
    }
}
