import AppKit
import KoModel
import SidebarFeed

extension SessionMenuRow.Command {
    var title: String {
        switch self { case .rename: "Rename Session…"; case .close: "Close Session" }
    }
}

final class SessionMenuPanel: NSPanel {
    struct Anchor: Equatable {
        let bandBottom: CGFloat
        let textX: CGFloat
        let visible: NSRect
        let contentHeight: CGFloat
        init?(title: Sidebar.SessionTitleButton, contentHeight: CGFloat) {
            guard let host = title.window, let visible = host.screen?.visibleFrame else { return nil }
            bandBottom = host.frame.maxY - 44
            textX = host.convertToScreen(title.convert(NSRect(origin: title.textOrigin, size: .zero), to: nil)).minX
            self.visible = visible
            self.contentHeight = contentHeight
        }
    }
    enum Action {
        case session(SessionMenuRow.Target, newWindow: Bool)
        case create(UUID)
        case command(SessionMenuRow.Command)
    }

    private final class Card: NSView {
        override var isFlipped: Bool { true }
        override func draw(_ dirtyRect: NSRect) {
            Chrome.sessionMenuPaper.setFill()
            NSBezierPath(roundedRect: bounds, xRadius: 11, yRadius: 11).fill()
        }
    }

    private final class MenuButton: ActionButton {
        var pointed = false { didSet { needsDisplay = true } }
        var rowPointed = false { didSet { needsDisplay = true } }
        var moved: () -> Void = {}
        init(_ symbol: String, label: String) {
            super.init()
            image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)?.withSymbolConfiguration(.init(pointSize: 12, weight: .regular))
            imagePosition = .imageOnly
            toolTip = label
            setAccessibilityLabel(label)
            addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
        }
        required init?(coder: NSCoder) { nil }
        override func mouseMoved(with event: NSEvent) { moved() }
        override func mouseEntered(with event: NSEvent) { pointed = true }
        override func mouseExited(with event: NSEvent) { pointed = false }
        override func draw(_ dirtyRect: NSRect) {
            if pointed {
                Chrome.sessionMenuHover.setFill()
                NSBezierPath(roundedRect: bounds, xRadius: 5, yRadius: 5).fill()
            }
            contentTintColor = pointed ? Chrome.ink : rowPointed ? Chrome.inkSecondary : Chrome.inkTertiary
            super.draw(dirtyRect)
        }
    }

    private final class Row: ActionButton {
        let row: SessionMenuRow
        let newWindow: MenuButton?
        var pointed = false { didSet { newWindow?.rowPointed = pointed; needsDisplay = true } }
        var hover: () -> Void = {}
        var unhover: () -> Void = {}
        init(_ row: SessionMenuRow, frame: NSRect, activate: @escaping (Bool) -> Void) {
            self.row = row
            if case .session = row { newWindow = MenuButton("rectangle.on.rectangle", label: "Open in New Window") }
            else { newWindow = nil }
            super.init()
            self.frame = frame
            invoke = { activate(NSApp.currentEvent?.modifierFlags.contains(.option) == true) }
            switch row {
            case .session(_, let name, let checked, let elsewhere):
                setAccessibilityLabel(name)
                setAccessibilityValue([checked ? "Selected" : nil, elsewhere ? "Open in another window" : nil].compactMap { $0 }.joined(separator: ", "))
                if elsewhere {
                    let mark = NSImageView(frame: NSRect(x: frame.width - 45, y: 6, width: 14, height: 14))
                    mark.image = NSImage(systemSymbolName: "macwindow", accessibilityDescription: "Open in another window")?.withSymbolConfiguration(.init(pointSize: 12, weight: .regular))
                    mark.contentTintColor = Chrome.inkSecondary
                    addSubview(mark)
                }
            case .command(let command): setAccessibilityLabel(command.title)
            default: break
            }
            if let newWindow {
                newWindow.frame = NSRect(x: frame.width - 25, y: 3, width: 22, height: 20)
                newWindow.invoke = { activate(true) }
                newWindow.moved = { [weak self] in self?.hover() }
                addSubview(newWindow)
            }
            addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
        }
        required init?(coder: NSCoder) { nil }
        override func accessibilityChildren() -> [Any]? { newWindow.map { [$0] } ?? [] }
        override func mouseMoved(with event: NSEvent) { hover() }
        override func mouseExited(with event: NSEvent) { unhover() }
        override func draw(_ dirtyRect: NSRect) {
            if pointed && isEnabled {
                Chrome.sessionMenuHover.setFill()
                NSBezierPath(roundedRect: bounds, xRadius: 6, yRadius: 6).fill()
            }
            let name: String
            var trailing: CGFloat = 8
            switch row {
            case .session(_, let text, let checked, let elsewhere):
                name = text
                trailing = elsewhere ? 65 : 45
                if checked {
                    ("✓" as NSString).draw(in: NSRect(x: 8, y: 6, width: 14, height: 15), withAttributes: [.font: NSFont.systemFont(ofSize: 11, weight: .semibold), .foregroundColor: Chrome.ink])
                }
            case .command(let command): name = command.title
            default: return
            }
            let style = NSMutableParagraphStyle()
            style.lineBreakMode = .byTruncatingTail
            (name as NSString).draw(in: NSRect(x: 26, y: 5, width: bounds.width - 26 - trailing, height: 17), withAttributes: [.font: NSFont.systemFont(ofSize: 13), .foregroundColor: isEnabled ? Chrome.ink : Chrome.inkTertiary, .paragraphStyle: style])
        }
    }

    private let card = Card()
    private let scroll = NSScrollView()
    private let group = Card()
    private var rowViews: [Int: Row] = [:]
    private var rows: [SessionMenuRow] = []
    private var selectedIndex: Int?
    #if KIDO_VISUAL
    var visualSelectedIndex: Int? { selectedIndex }
    var visualRows: [SessionMenuRow] { rows }
    #endif
    private var highlightsSelection = false
    private var prefix = ""
    private var prefixTime: TimeInterval = 0
    private let commands = Card()
    var activate: (Action) -> Void = { _ in }
    var dismiss: () -> Void = {}
    var moved: () -> Void = {}
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    init() {
        super.init(contentRect: NSRect(x: 0, y: 0, width: 300, height: 10), styleMask: [.borderless], backing: .buffered, defer: false)
        isReleasedWhenClosed = false
        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        hidesOnDeactivate = false
        becomesKeyOnlyIfNeeded = false
        level = .floating
        acceptsMouseMovedEvents = true
        setAccessibilitySubrole(.floatingWindow)
        setAccessibilityLabel("Sessions")
        contentView = card
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        scroll.documentView = group
        card.addSubview(scroll)
        card.addSubview(commands)
    }

    @discardableResult func update(_ rows: [SessionMenuRow]) -> Bool {
        guard self.rows != rows else { return false }
        let previousHeights = (group: group.frame.height, commands: commands.frame.height)
        let previous = selectedIndex.flatMap { self.rows.indices.contains($0) ? self.rows[$0] : nil }
        self.rows = rows
        group.subviews.forEach { $0.removeFromSuperview() }
        commands.subviews.forEach { $0.removeFromSuperview() }
        rowViews = [:]
        var y: CGFloat = 0
        var commandY: CGFloat = 11
        let hasSession = rows.contains { if case .session(_, _, true, _) = $0 { return true }; return false }
        for (index, row) in rows.enumerated() {
            switch row {
            case .header(let id, let place, let control):
                let text: String
                switch place { case .local: text = "Local"; case .remote(let identity): text = identity }
                let label = NSTextField(labelWithString: text)
                label.font = .systemFont(ofSize: 11, weight: .semibold)
                label.textColor = Chrome.inkSecondary
                label.lineBreakMode = .byTruncatingTail
                label.frame = NSRect(x: 26, y: y + 9, width: 220, height: 16)
                group.addSubview(label)
                if case .remote = place {
                    let cloud = NSImageView(frame: NSRect(x: 9.5, y: y + 11.5, width: 11, height: 11))
                    cloud.image = NSImage(systemSymbolName: "cloud", accessibilityDescription: "Remote host")
                    cloud.contentTintColor = Chrome.inkSecondary
                    group.addSubview(cloud)
                }
                switch control {
                case .create:
                    let plus = MenuButton("plus", label: "New Session")
                    plus.rowPointed = true
                    plus.frame = NSRect(x: 265, y: y + 7, width: 22, height: 20)
                    plus.invoke = { [weak self] in self?.activate(.create(id)) }
                    group.addSubview(plus)
                case .connecting:
                    let spinner = NSProgressIndicator(frame: NSRect(x: 270, y: y + 11, width: 12, height: 12))
                    spinner.style = .spinning
                    spinner.controlSize = .small
                    spinner.startAnimation(nil)
                    group.addSubview(spinner)
                }
                y += 28
            case .separator:
                let separator = NSBox(frame: NSRect(x: 8, y: 5, width: 274, height: 1))
                separator.boxType = .separator
                commands.addSubview(separator)
            case .session(let id, _, _, _):
                let view = Row(row, frame: NSRect(x: 0, y: y, width: 290, height: 26)) { [weak self] in self?.activate(.session(id, newWindow: $0)) }
                rowViews[index] = view
                group.addSubview(view)
                y += 26
            case .command(let command):
                let view = Row(row, frame: NSRect(x: 0, y: commandY, width: 290, height: 26)) { [weak self] _ in self?.activate(.command(command)) }
                view.isEnabled = hasSession
                rowViews[index] = view
                commands.addSubview(view)
                commandY += 26
            }
            if let view = rowViews[index] {
                view.hover = { [weak self] in self?.select(index, highlight: true) }
                view.unhover = { [weak self] in
                    guard let self, selectedIndex == index else { return }
                    select(index, highlight: false)
                }
            }
        }
        group.frame = NSRect(x: 0, y: 0, width: 290, height: y)
        commands.setFrameSize(NSSize(width: 290, height: commandY))
        selectedIndex = previous.flatMap { previous in
            rows.firstIndex { row in
                switch (previous, row) {
                case (.session(let old, _, _, _), .session(let id, _, _, _)): old == id
                case (.command(let old), .command(let command)): old == command
                default: false
                }
            }
        } ?? rows.firstIndex { if case .session(_, _, true, _) = $0 { return true }; return false }
        if let selectedIndex { rowViews[selectedIndex]?.pointed = highlightsSelection }
        return previousHeights != (group: group.frame.height, commands: commands.frame.height)
    }

    private func select(_ index: Int?, highlight: Bool, reveal: Bool = false) {
        guard selectedIndex != index || highlightsSelection != highlight else { return }
        if let selectedIndex { rowViews[selectedIndex]?.pointed = false }
        selectedIndex = index
        highlightsSelection = highlight
        if let index { rowViews[index]?.pointed = highlight }
        if reveal { revealSelection() }
    }

    func revealSelection() {
        if let selectedIndex, let view = rowViews[selectedIndex], view.superview === group { group.scrollToVisible(view.frame) }
    }

    override func keyDown(with event: NSEvent) {
        switch event.keyCode {
        case 53: dismiss()
        case 125, 126:
            prefix = ""
            let choices = rowViews.keys.filter { rowViews[$0]?.isEnabled == true }.sorted()
            let position = selectedIndex.flatMap { choices.firstIndex(of: $0) }
            let next = position.map { min(max($0 + (event.keyCode == 125 ? 1 : -1), 0), choices.count - 1) } ?? (event.keyCode == 125 ? 0 : choices.count - 1)
            if choices.indices.contains(next) { select(choices[next], highlight: true, reveal: true) }
        case 36, 76:
            guard let selectedIndex, rowViews[selectedIndex]?.isEnabled == true else { return }
            switch rows[selectedIndex] {
            case .session(let id, _, _, _): activate(.session(id, newWindow: event.modifierFlags.contains(.option)))
            case .command(let command): activate(.command(command))
            default: break
            }
        default:
            guard event.modifierFlags.intersection([.command, .control, .option]).isEmpty,
                  let text = event.characters, !text.isEmpty,
                  text.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) && !CharacterSet.illegalCharacters.contains($0) && !(0xF700...0xF8FF).contains($0.value) }) else { return super.keyDown(with: event) }
            if event.timestamp - prefixTime >= 1 { prefix = "" }
            prefix += text.lowercased()
            prefixTime = event.timestamp
            if let index = rows.firstIndex(where: { if case .session(_, let name, _, _) = $0 { return name.lowercased().hasPrefix(prefix) }; return false }) { select(index, highlight: true, reveal: true) }
        }
    }
    override func resignKey() { super.resignKey(); moved() }

    func place(_ anchor: Anchor) {
        let fixedHeight = commands.frame.height + 10
        let height = min(group.frame.height + fixedHeight, max(fixedHeight, anchor.contentHeight - 8))
        scroll.frame = NSRect(x: 5, y: 5, width: 290, height: max(0, height - fixedHeight))
        commands.setFrameOrigin(NSPoint(x: 5, y: height - commands.frame.height - 5))
        setContentSize(NSSize(width: 300, height: height))
        let x = min(max(anchor.textX - 6, anchor.visible.minX), anchor.visible.maxX - frame.width)
        let top = anchor.bandBottom - 2
        let bottom = min(max(top - frame.height, anchor.visible.minY), anchor.visible.maxY - frame.height)
        setFrameOrigin(NSPoint(x: x, y: bottom))
    }
}
