import AppKit
import KoModel
import SidebarFeed

extension SessionMenuRow.Command {
    var title: String {
        switch self { case .rename: "Rename Session…"; case .close: "Close Session" }
    }
}

final class SessionMenuPanel: NSPanel {
    private static let textX: CGFloat = 26
    // AppKit's titleRect and drawingRect do not report the text field's drawing inset.
    private static let textFieldInset: CGFloat = 2
    struct Anchor: Equatable {
        let bandBottom: CGFloat
        let textX: CGFloat
        let visible: NSRect
        let contentHeight: CGFloat
        @MainActor init?(title: Sidebar.SessionTitleButton, contentHeight: CGFloat) {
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
        case host(String)
        case connectRemote
        case reconnect(UUID)
        case disconnect(UUID)
        case command(SessionMenuRow.Command)
    }

    private final class Card: NSView {
        override var isFlipped: Bool { true }
        override func draw(_ dirtyRect: NSRect) {
            Chrome.sessionMenuPaper.setFill()
            NSBezierPath(roundedRect: bounds, xRadius: 11, yRadius: 11).fill()
        }
    }

    private final class Header: NSView {
        override var isFlipped: Bool { true }
        var disconnect: (() -> Void)?
        override func menu(for event: NSEvent) -> NSMenu? {
            guard disconnect != nil else { return nil }
            let menu = NSMenu()
            let item = NSMenuItem(title: "Disconnect", action: #selector(disconnectHost), keyEquivalent: "")
            item.target = self
            menu.addItem(item)
            return menu
        }
        @objc private func disconnectHost() { disconnect?() }
    }

    private final class MenuButton: ActionButton {
        private final class SymbolCell: NSButtonCell {
            var centerY: CGFloat = 0
            override func imageRect(forBounds rect: NSRect) -> NSRect {
                var frame = super.imageRect(forBounds: rect)
                guard let image, image.size.height > 0 else { return frame }
                let center = frame.minY + (image.size.height - image.alignmentRect.midY) * frame.height / image.size.height
                frame.origin.y += centerY - center
                return frame
            }
        }
        var symbolCenterY: CGFloat {
            get { (cell as? SymbolCell)?.centerY ?? 0 }
            set { (cell as? SymbolCell)?.centerY = newValue }
        }
        var pointed = false { didSet { needsDisplay = true } }
        var rowPointed = false { didSet { needsDisplay = true } }
        var moved: () -> Void = {}
        init(_ symbol: String, label: String, configuration: NSImage.SymbolConfiguration = .init(pointSize: 12, weight: .regular)) {
            super.init()
            let target = self.target
            let action = self.action
            cell = SymbolCell()
            self.target = target
            self.action = action
            isBordered = false
            (cell as? NSButtonCell)?.highlightsBy = []
            image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)?.withSymbolConfiguration(configuration)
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
        private let activate: (Bool) -> Void
        var pointed = false { didSet { newWindow?.rowPointed = pointed; needsDisplay = true } }
        var hover: () -> Void = {}
        var unhover: () -> Void = {}
        init(_ row: SessionMenuRow, frame: NSRect, activate: @escaping (Bool) -> Void) {
            self.row = row
            self.activate = activate
            if case .session(_, _, let presence, _) = row, presence.offersNewWindow { newWindow = MenuButton("rectangle.on.rectangle", label: "Open in New Window") }
            else { newWindow = nil }
            super.init()
            self.frame = frame
            invoke = { [weak self] in self?.click(modifiers: NSApp.currentEvent?.modifierFlags ?? []) }
            switch row {
            case .session(_, let name, let presence, _):
                setAccessibilityLabel(presence == .closed ? name + ", stopped" : name)
                setAccessibilityValue([presence == .selected ? "Selected" : nil, presence == .elsewhere ? "Open in another window" : nil].compactMap { $0 }.joined(separator: ", "))
                if presence == .elsewhere {
                    let font = NSFont.systemFont(ofSize: 13)
                    let mark = NSImageView(frame: NSRect(x: frame.width - 21, y: 5 + font.ascender - font.capHeight / 2 - 7, width: 14, height: 14))
                    mark.image = NSImage(systemSymbolName: "macwindow", accessibilityDescription: "Open in another window")?.withSymbolConfiguration(.init(pointSize: 12, weight: .regular))
                    mark.contentTintColor = Chrome.inkSecondary
                    addSubview(mark)
                }
            case .host(_, let name, _):
                setAccessibilityLabel(name)
                let cloud = NSImageView(frame: NSRect(x: 8, y: 6, width: 14, height: 14))
                cloud.image = NSImage(systemSymbolName: "cloud", accessibilityDescription: nil)?.withSymbolConfiguration(.init(pointSize: 14, weight: .regular))
                cloud.contentTintColor = Chrome.inkSecondary
                addSubview(cloud)
            case .connectRemote: setAccessibilityLabel("Connect to Remote Host…")
            case .command(let command): setAccessibilityLabel(command.title)
            default: break
            }
            if let newWindow {
                newWindow.frame = NSRect(x: frame.width - 25, y: 3, width: 22, height: 20)
                let font = NSFont.systemFont(ofSize: 13)
                newWindow.symbolCenterY = 5 + font.ascender - font.capHeight / 2 - newWindow.frame.minY
                newWindow.invoke = { activate(true) }
                newWindow.moved = { [weak self] in self?.hover() }
                addSubview(newWindow)
            }
            addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
        }
        required init?(coder: NSCoder) { nil }
        func click(modifiers: NSEvent.ModifierFlags) { activate(newWindow != nil && modifiers.contains(.option)) }
        override func accessibilityChildren() -> [Any]? { newWindow.map { [$0] } ?? [] }
        override func mouseMoved(with event: NSEvent) { hover() }
        override func mouseExited(with event: NSEvent) { unhover() }
        override func draw(_ dirtyRect: NSRect) {
            if pointed && isEnabled {
                Chrome.sessionMenuHover.setFill()
                NSBezierPath(roundedRect: bounds, xRadius: 6, yRadius: 6).fill()
            }
            let name: String
            var color = Chrome.ink
            var trailing: CGFloat = 8
            switch row {
            case .session(_, let text, let presence, let availability):
                name = text
                if availability == .outage || presence == .closed { color = Chrome.inkSecondary }
                trailing = 30
                if presence == .closed {
                    let font = NSFont.systemFont(ofSize: 11)
                    let attributes: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: Chrome.inkTertiary]
                    let word = "stopped" as NSString
                    let width = word.size(withAttributes: attributes).width
                    word.draw(at: NSPoint(x: bounds.width - 30 - width, y: 5 + NSFont.systemFont(ofSize: 13).ascender - font.ascender), withAttributes: attributes)
                    trailing += width + 8
                }
                if presence == .selected {
                    ("✓" as NSString).draw(in: NSRect(x: 8, y: 6, width: 14, height: 15), withAttributes: [.font: NSFont.systemFont(ofSize: 11, weight: .semibold), .foregroundColor: Chrome.ink])
                }
            case .host(_, let text, let state):
                name = text
                color = Chrome.inkSecondary
                if pointed, state != .connecting {
                    let hint: String
                    if case .failed = state { hint = "Try Again" } else { hint = "Connect" }
                    (hint as NSString).draw(in: NSRect(x: bounds.width - 58, y: 6, width: 50, height: 16), withAttributes: [.font: NSFont.systemFont(ofSize: 11), .foregroundColor: Chrome.inkSecondary])
                    trailing = 66
                }
            case .connectRemote:
                name = "Connect to Remote Host…"
                trailing = 55
                let font = NSFont.systemFont(ofSize: 12)
                let attributes: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: Chrome.inkSecondary]
                let shortcut = "⇧⌘K" as NSString
                let symbolCell = NSButtonCell()
                symbolCell.isBordered = false
                symbolCell.imagePosition = .imageOnly
                symbolCell.image = NSImage(systemSymbolName: "rectangle.on.rectangle", accessibilityDescription: nil)?.withSymbolConfiguration(.init(pointSize: 12, weight: .regular))
                let right = bounds.width - 25 + symbolCell.imageRect(forBounds: NSRect(x: 0, y: 0, width: 22, height: 20)).maxX
                shortcut.draw(at: NSPoint(x: right - shortcut.size(withAttributes: attributes).width, y: 5 + NSFont.systemFont(ofSize: 13).ascender - font.ascender), withAttributes: attributes)
            case .command(let command): name = command.title
            default: return
            }
            let style = NSMutableParagraphStyle()
            style.lineBreakMode = .byTruncatingTail
            (name as NSString).draw(in: NSRect(x: SessionMenuPanel.textX, y: 5, width: bounds.width - SessionMenuPanel.textX - trailing, height: 17), withAttributes: [.font: NSFont.systemFont(ofSize: 13), .foregroundColor: isEnabled ? color : Chrome.inkTertiary, .paragraphStyle: style])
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
    func visualClickSession(_ target: SessionMenuRow.Target, modifiers: NSEvent.ModifierFlags) {
        guard let index = rows.firstIndex(where: { if case .session(let id, _, _, _) = $0 { id == target } else { false } }) else { return }
        rowViews[index]?.click(modifiers: modifiers)
    }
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
        let hasSession = rows.contains { if case .session(_, _, .selected, _) = $0 { return true }; return false }
        for (index, row) in rows.enumerated() {
            switch row {
            case .header(let id, let place, let control):
                let header = Header()
                if case .remote = place {
                    header.disconnect = { [weak self] in self?.activate(.disconnect(id)) }
                }
                header.frame = NSRect(x: 0, y: y, width: 290, height: 28)
                group.addSubview(header)
                let text: String
                switch place { case .local: text = "Local"; case .remote(let identity): text = identity }
                let label = NSTextField(labelWithString: text)
                label.font = .systemFont(ofSize: 11, weight: .semibold)
                label.textColor = Chrome.inkSecondary
                label.lineBreakMode = .byTruncatingTail
                label.frame = NSRect(x: Self.textX - Self.textFieldInset, y: 9, width: 220 + Self.textFieldInset, height: 16)
                header.addSubview(label)
                let centerY = label.frame.minY + label.firstBaselineOffsetFromTop - (label.font?.capHeight ?? 0) / 2
                if case .remote = place {
                    let cloud = NSImageView(frame: NSRect(x: 9.5, y: 11.5, width: 11, height: 11))
                    cloud.image = NSImage(systemSymbolName: "cloud", accessibilityDescription: "Remote host")
                    cloud.contentTintColor = Chrome.inkSecondary
                    header.addSubview(cloud)
                }
                switch control {
                case .create, .reconnect:
                    let retry: Bool
                    if case .reconnect = control { retry = true } else { retry = false }
                    let plus = MenuButton(retry ? "arrow.clockwise" : "plus", label: retry ? "Reconnect" : "New Session", configuration: .init(pointSize: 9, weight: .semibold))
                    plus.rowPointed = true
                    plus.frame = NSRect(x: 265, y: 7, width: 22, height: 20)
                    plus.symbolCenterY = centerY - plus.frame.minY
                    plus.invoke = { [weak self] in self?.activate(retry ? .reconnect(id) : .create(id)) }
                    header.addSubview(plus)
                case .connecting:
                    let spinner = NSProgressIndicator(frame: NSRect(x: 270, y: 11, width: 12, height: 12))
                    spinner.style = .spinning
                    spinner.controlSize = .small
                    spinner.startAnimation(nil)
                    header.addSubview(spinner)
                }
                y += 28
                if case .reconnect(let reason) = control { y += addReason(reason, at: y) }
            case .hostSeparator:
                let separator = NSBox(frame: NSRect(x: 8, y: y + 5, width: 274, height: 1))
                separator.boxType = .separator
                group.addSubview(separator)
                y += 11
            case .separator:
                let separator = NSBox(frame: NSRect(x: 8, y: 5, width: 274, height: 1))
                separator.boxType = .separator
                commands.addSubview(separator)
            case .session(let id, _, _, _):
                let view = Row(row, frame: NSRect(x: 0, y: y, width: 290, height: 26)) { [weak self] in self?.activate(.session(id, newWindow: $0)) }
                rowViews[index] = view
                group.addSubview(view)
                y += 26
            case .host(let key, _, let state):
                let view = Row(row, frame: NSRect(x: 0, y: y, width: 290, height: 26)) { [weak self] _ in self?.activate(.host(key)) }
                rowViews[index] = view
                group.addSubview(view)
                if state == .connecting {
                    let spinner = NSProgressIndicator(frame: NSRect(x: 270, y: y + 7, width: 12, height: 12))
                    spinner.style = .spinning
                    spinner.controlSize = .small
                    spinner.startAnimation(nil)
                    group.addSubview(spinner)
                }
                y += 26
                if case .failed(let reason) = state { y += addReason(reason, at: y) }
            case .connectRemote:
                let view = Row(row, frame: NSRect(x: 0, y: y, width: 290, height: 26)) { [weak self] _ in self?.activate(.connectRemote) }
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
                case (.host(let old, _, _), .host(let key, _, _)): old == key
                case (.connectRemote, .connectRemote): true
                case (.command(let old), .command(let command)): old == command
                default: false
                }
            }
        } ?? rows.firstIndex { if case .session(_, _, .selected, _) = $0 { return true }; return false }
        if let selectedIndex { rowViews[selectedIndex]?.pointed = highlightsSelection }
        return previousHeights != (group: group.frame.height, commands: commands.frame.height)
    }

    private func addReason(_ reason: String, at y: CGFloat) -> CGFloat {
        let label = NSTextField(wrappingLabelWithString: reason)
        label.maximumNumberOfLines = 2
        label.lineBreakMode = .byTruncatingTail
        let style = NSMutableParagraphStyle()
        style.minimumLineHeight = 14
        style.maximumLineHeight = 14
        label.attributedStringValue = NSAttributedString(string: reason, attributes: [.font: NSFont.systemFont(ofSize: 11), .foregroundColor: Chrome.errorText, .paragraphStyle: style])
        let height = min(28, label.sizeThatFits(NSSize(width: 234, height: 28)).height)
        label.frame = NSRect(x: Self.textX, y: y, width: 260 - Self.textX, height: height)
        group.addSubview(label)
        return height + 4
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
            case .session(let id, _, let presence, _): activate(.session(id, newWindow: presence.offersNewWindow && event.modifierFlags.contains(.option)))
            case .host(let key, _, _): activate(.host(key))
            case .connectRemote: activate(.connectRemote)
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
            if let index = rows.firstIndex(where: { switch $0 { case .session(_, let name, _, _), .host(_, let name, _): return name.lowercased().hasPrefix(prefix); default: return false } }) { select(index, highlight: true, reveal: true) }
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
