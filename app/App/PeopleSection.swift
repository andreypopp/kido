import AppKit

final class PeopleSection: FoldingSection<String> {
    struct Row: Equatable {
        let login: String
        let name: String
        let place: String
        let tooltip: String
        let reachable: Bool
    }

    var rows: [Row] = [] {
        didSet {
            guard rows != oldValue else { return }
            updateHover(nil)
            keysChanged()
        }
    }
    var open: (String) -> Void = { _ in }

    override var keys: [String] { rows.map(\.login) }

    init(metrics: SidebarMetrics) {
        super.init(metrics: metrics, title: "People", defaultsKey: "peopleCollapsed")
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override func rebuild() {
        super.rebuild()
        window?.invalidateCursorRects(for: self)
    }

    override func resetCursorRects() {
        guard !collapsed else { return }
        for (index, row) in rows.enumerated() where row.reachable { addCursorRect(rowRect(index), cursor: .pointingHand) }
    }

    private func updateHover(_ index: Int?) {
        hover = index.flatMap { rows[$0].reachable ? $0 : nil }
        toolTip = index.map { rows[$0].tooltip }
        needsDisplay = true
    }

    override func mouseMoved(with event: NSEvent) {
        updateHover(rowIndex(at: convert(event.locationInWindow, from: nil)))
    }

    override func mouseExited(with event: NSEvent) {
        updateHover(nil)
    }

    override func clicked(_ index: Int, at point: NSPoint, event: NSEvent) {
        activate(rows[index].login, space: false)
    }

    override func activate(_ key: String, space: Bool) {
        if rows.contains(where: { $0.login == key && $0.reachable }) { open(key) }
    }

    override func drawSummary(after label: NSRect, right: CGFloat) {
        let count = "\(rows.count)"
        let width = ceil((count as NSString).size(withAttributes: [.font: metrics.code]).width)
        text(count, rect: NSRect(x: right - width, y: metrics.inset, width: width, height: metrics.detail + 5), font: metrics.code, color: Chrome.inkSecondary)
    }

    override func drawRow(_ index: Int, in rect: NSRect) {
        let row = rows[index]
        let right = rect.maxX - metrics.innerInset
        let natural = ceil((row.name as NSString).size(withAttributes: [.font: metrics.regular]).width)
        let width = min(natural, max(0, right - metrics.paneTitleX))
        text(row.name, rect: NSRect(x: metrics.paneTitleX, y: rect.minY + 5, width: width, height: metrics.footerTextLine), font: metrics.regular, color: Chrome.ink)
        let x = metrics.paneTitleX + width + 6
        text(row.place, rect: NSRect(x: x, y: rect.minY + 5 + metrics.detailBaseline, width: max(0, right - x), height: metrics.footerTextLine), font: metrics.tail, color: Chrome.inkSecondary)
    }
}
