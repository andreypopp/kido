import AppKit
import KoModel

final class RuntimeSection: FoldingSection<RuntimeKey> {
    struct Row: Equatable {
        let runtime: KoSchema.ClientRuntime
        let panes: Int
        let stopping: Bool

        var spins: Bool {
            if stopping { return true }
            if case .starting = runtime.state { return true }
            return false
        }

        var canStart: Bool {
            guard !stopping else { return false }
            switch runtime.state {
            case .down, .failed: return true
            case .up, .starting: return false
            }
        }

        var failure: String? { stopping ? nil : runtime.state.failure }

        var detail: String {
            var text = runtime.kind.rawValue + " · " + (stopping ? "stopping" : runtime.state.stateWord)
            if let failure { text += ": " + failure }
            if !stopping, case .up = runtime.state, panes > 0 {
                text += " · \(panes) pane" + (panes == 1 ? "" : "s")
            }
            return text
        }
    }

    var rows: [Row] = [] {
        didSet {
            guard rows != oldValue else { return }
            keysChanged()
        }
    }
    var configError: String? {
        didSet {
            if configError != oldValue { rebuild() }
        }
    }
    var dark = false {
        didSet {
            if dark != oldValue { needsDisplay = true }
        }
    }
    var start: (RuntimeKey) -> Void = { _ in }
    var stop: (RuntimeKey) -> Void = { _ in }
    var open: (RuntimeKey) -> Void = { _ in }
    var enabled = true
    private var buttonHover = false
    private var spinners: [(key: RuntimeKey, view: NSProgressIndicator)] = []
    private var aggregate = ""
    private var narrowAggregate = ""
    private var failedPart: String?
    override var keys: [RuntimeKey] { rows.map { $0.runtime.key } }
    override var extraLines: Int { configError == nil ? 0 : 1 }

    init(metrics: SidebarMetrics) {
        super.init(metrics: metrics, title: "Runtimes", defaultsKey: "runtimesCollapsed")
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override func metricsChanged() {
        updateHover(nil, button: false, tooltip: nil)
        super.metricsChanged()
    }

    func actionRect(_ index: Int) -> NSRect {
        let row = rowRect(index)
        let size = max(22, metrics.actionGlyph + 12)
        return NSRect(x: row.maxX - metrics.innerInset - (metrics.detail + 5) / 2 - size / 2, y: row.midY - size / 2, width: size, height: size)
    }

    private func nameWidth(_ row: Row) -> CGFloat {
        let width = (row.runtime.name as NSString).size(withAttributes: [.font: metrics.regular]).width
        return min(width, max((metrics.title * 96 / 14).rounded(), bounds.width - metrics.paneTitleX - metrics.inset - metrics.innerInset - metrics.footerActionSlot - metrics.spinnerSlot - 10))
    }

    override func rebuild() {
        var up = 0, starting = 0, stopping = 0, failed = 0
        for row in rows {
            if row.stopping { stopping += 1; continue }
            switch row.runtime.state {
            case .up: up += 1
            case .starting: starting += 1
            case .failed: failed += 1
            case .down: break
            }
        }
        let parts = [(up, "up"), (starting, "starting"), (stopping, "stopping"), (failed, "failed")]
            .filter { $0.0 > 0 }.map { "\($0.0) \($0.1)" }
        aggregate = configError != nil ? "config error" : parts.isEmpty ? "\(rows.count) down" : parts.joined(separator: " · ")
        narrowAggregate = [(failed, "failed"), (stopping, "stopping"), (starting, "starting"), (up, "up")]
            .first { $0.0 > 0 }.map { "\($0.0) \($0.1)" } ?? aggregate
        failedPart = failed > 0 ? "\(failed) failed" : nil
        let spinning = collapsed ? [] : rows.filter { $0.spins }.map { $0.runtime.key }
        for spinner in spinners where !spinning.contains(spinner.key) {
            spinner.view.removeFromSuperview()
        }
        spinners.removeAll { !spinning.contains($0.key) }
        for key in spinning where !spinners.contains(where: { $0.key == key }) {
            let spinner = miniSpinner()
            addSubview(spinner)
            spinner.startAnimation(nil)
            spinners.append((key, spinner))
        }
        super.rebuild()
    }

    override func layout() {
        super.layout()
        for spinner in spinners {
            guard let index = rows.firstIndex(where: { $0.runtime.key == spinner.key }) else { continue }
            let row = rows[index]
            let rect = rowRect(index)
            let x = metrics.paneTitleX + nameWidth(row) + 6
            let width = (row.detail as NSString).size(withAttributes: [.font: metrics.tail]).width
            let right = rect.maxX - metrics.innerInset - (hover == index ? metrics.footerActionSlot : 0) - metrics.spinnerSlot
            spinner.view.frame = NSRect(x: min(x + width, right) + 5, y: rect.midY - metrics.spinner / 2, width: metrics.spinner, height: metrics.spinner)
        }
    }

    private func updateHover(_ index: Int?, button: Bool, tooltip: String?) {
        guard hover != index || buttonHover != button || toolTip != tooltip else { return }
        if hover != index, [hover, index].contains(where: { $0.map { rows.indices.contains($0) && rows[$0].spins } ?? false }) {
            needsLayout = true
        }
        hover = index
        buttonHover = button
        toolTip = tooltip
        needsDisplay = true
    }

    override func mouseMoved(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        let index = rowIndex(at: point)
        let button = index.map { actionRect($0).contains(point) } ?? false
        var tooltip: String?
        if let index {
            let row = rows[index]
            tooltip = row.failure
            if button, !row.stopping { tooltip = (row.canStart ? "Start " : "Shut Down ") + row.runtime.name }
        }
        if configError != nil, point.y >= headerRect.maxY, point.y < rowsTop { tooltip = configError }
        updateHover(index, button: button, tooltip: tooltip)
    }

    override func mouseExited(with event: NSEvent) {
        updateHover(nil, button: false, tooltip: nil)
    }

    override func clicked(_ index: Int, at point: NSPoint, event: NSEvent) {
        let row = rows[index]
        if actionRect(index).contains(point) {
            act(row)
        } else if event.clickCount == 2 {
            open(row.runtime.key)
        }
    }

    override func activate(_ key: RuntimeKey, space: Bool) {
        guard let row = selectedRow else { return }
        if space { act(row) } else { open(key) }
    }

    private func act(_ row: Row) {
        guard enabled, !row.stopping else { return }
        if row.canStart { start(row.runtime.key) } else { stop(row.runtime.key) }
    }

    private func copy(_ key: RuntimeKey) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(key.name, forType: .string)
    }

    override func menu(for event: NSEvent) -> NSMenu? {
        let point = convert(event.locationInWindow, from: nil)
        guard let index = rowIndex(at: point) else { return nil }
        return contextMenu(rows[index])
    }

    private func contextMenu(_ row: Row) -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        let items = [
            ("Start", #selector(startItem), enabled && row.canStart),
            ("Shut Down…", #selector(stopItem), enabled && !row.stopping && !row.canStart),
            ("Copy Name", #selector(copyItem), true),
        ]
        for (title, action, enabled) in items {
            if title == "Copy Name" { menu.addItem(.separator()) }
            let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
            item.target = self
            item.representedObject = row.runtime.key
            item.isEnabled = enabled
            menu.addItem(item)
        }
        return menu
    }

    private var selectedRow: Row? {
        selectedKey.flatMap { key in rows.first { $0.runtime.key == key } }
    }

    @objc private func startItem(_ sender: NSMenuItem) {
        if let key = sender.representedObject as? RuntimeKey { start(key) }
    }

    @objc private func stopItem(_ sender: NSMenuItem) {
        if let key = sender.representedObject as? RuntimeKey { stop(key) }
    }

    @objc private func copyItem(_ sender: NSMenuItem) {
        if let key = sender.representedObject as? RuntimeKey { copy(key) }
    }

    override func keyDown(with event: NSEvent) {
        let modifiers = event.modifierFlags.intersection([.command, .control, .option, .shift])
        if modifiers == .command && event.charactersIgnoringModifiers == "c" {
            if let row = selectedRow { copy(row.runtime.key) }
            return
        }
        guard modifiers.isEmpty, event.keyCode == 110 else { return super.keyDown(with: event) }
        if let row = selectedRow, let index = rows.firstIndex(where: { $0.runtime.key == row.runtime.key }) {
            contextMenu(row).popUp(positioning: nil, at: NSPoint(x: metrics.paneTitleX - 8, y: rowRect(index).maxY), in: self)
        }
    }

    private func symbol(_ name: String, rect: NSRect, configuration: NSImage.SymbolConfiguration) {
        guard let image = NSImage(systemSymbolName: name, accessibilityDescription: nil)?.withSymbolConfiguration(configuration) else { return }
        image.draw(in: rect, from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
    }

    override func drawSummary(after label: NSRect, right countRight: CGFloat) {
        let available = max(0, countRight - label.maxX - 8)
        let shown = (aggregate as NSString).size(withAttributes: [.font: metrics.code]).width > available && configError == nil ? narrowAggregate : aggregate
        let width = min(available, (shown as NSString).size(withAttributes: [.font: metrics.code]).width)
        let aggregateText = NSMutableAttributedString(string: shown, attributes: [.font: metrics.code, .foregroundColor: Chrome.inkSecondary])
        if configError != nil {
            aggregateText.addAttribute(.foregroundColor, value: Chrome.errorText, range: NSRange(location: 0, length: aggregateText.length))
        } else if let failedPart, let range = shown.range(of: failedPart) {
            aggregateText.addAttribute(.foregroundColor, value: Chrome.errorText, range: NSRange(range, in: shown))
        }
        aggregateText.draw(in: NSRect(x: countRight - width, y: metrics.inset, width: width, height: metrics.detail + 5))
    }

    override func drawExtraLines() {
        if let configError {
            symbol("exclamationmark.triangle.fill", rect: NSRect(x: metrics.paneTitleX - 22, y: headerRect.maxY + (metrics.footerRow - metrics.errorGlyph) / 2 + 0.5, width: metrics.errorGlyph, height: metrics.errorGlyph), configuration: .init(pointSize: metrics.errorGlyph, weight: .regular).applying(.init(paletteColors: [Chrome.onError, Chrome.errorText])))
            let message = configError.range(of: ": runtimes:").map { String(configError[$0.lowerBound...].dropFirst(2)) } ?? configError
            text(message, rect: NSRect(x: metrics.paneTitleX, y: headerRect.maxY + 5, width: bounds.width - metrics.paneTitleX - metrics.inset - metrics.innerInset, height: metrics.footerTextLine), font: metrics.regular, color: Chrome.errorText)
        }
    }

    override func drawRow(_ index: Int, in rect: NSRect) {
        let row = rows[index]
        Chrome.drawRuntimeSwatch(RuntimeMark.known(row.runtime, routed: false), at: NSPoint(x: metrics.numberRight - 3, y: rect.midY), dark: dark)
        let nameWidth = nameWidth(row)
        text(row.runtime.name, rect: NSRect(x: metrics.paneTitleX, y: rect.minY + 5, width: nameWidth, height: metrics.footerTextLine), font: metrics.regular, color: Chrome.ink)
        let x = metrics.paneTitleX + nameWidth + 6
        let right = rect.maxX - metrics.innerInset - (hover == index ? metrics.footerActionSlot : 0) - (row.spins ? metrics.spinnerSlot : 0)
        let detail = row.detail
        let detailText = NSMutableAttributedString(string: detail, attributes: [.font: metrics.tail, .foregroundColor: Chrome.inkSecondary, .paragraphStyle: paragraph])
        if row.failure != nil, let range = detail.range(of: "failed:") {
            let start = NSRange(range, in: detail).location
            detailText.addAttribute(.foregroundColor, value: Chrome.errorText, range: NSRange(location: start, length: detailText.length - start))
        }
        detailText.draw(in: NSRect(x: x, y: rect.minY + 5 + metrics.detailBaseline, width: max(0, right - x), height: metrics.footerTextLine))
        if hover == index && !row.stopping {
            let action = actionRect(index)
            if buttonHover {
                Chrome.closeHover.setFill()
                let size = metrics.detail + 5
                let background = NSRect(x: action.midX - size / 2, y: action.midY - size / 2, width: size, height: size)
                NSBezierPath(roundedRect: background, xRadius: 4, yRadius: 4).fill()
            }
            let glyph = metrics.actionGlyph
            symbol(row.canStart ? "play.fill" : "stop.fill", rect: NSRect(x: action.midX - glyph / 2, y: action.midY - glyph / 2, width: glyph, height: glyph), configuration: .init(pointSize: glyph, weight: .regular).applying(.init(hierarchicalColor: buttonHover ? Chrome.ink : Chrome.inkSecondary)))
        }
    }
}
