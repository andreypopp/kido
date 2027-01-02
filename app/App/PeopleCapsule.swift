import AppKit
import SidebarFeed

// The people who look at a pane, at the pane's top right. It takes no mouse.
final class PeopleCapsule: PaneCapsule {
    static let height: CGFloat = 22
    private let label = NSTextField(labelWithString: "")
    private(set) var people: [PersonMark] = []

    init(runtime: GhosttyRuntime) {
        super.init(runtime: runtime, radius: 8)
        label.font = .systemFont(ofSize: 11, weight: .medium)
        label.textColor = Chrome.ink
        addSubview(label)
        isHidden = true
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    func show(_ people: [PersonMark]) {
        self.people = people
        setAccessibilityLabel("People: " + people.map(\.long).joined(separator: ", "))
        needsLayout = true
    }

    // 9pt before and after the text.
    func width(within room: CGFloat) -> CGFloat {
        let text = peopleText(people, width: room - 18, measure: measure)
        label.stringValue = text
        return text.isEmpty ? 0 : measure(text) + 18
    }

    private func measure(_ text: String) -> CGFloat {
        ceil((text as NSString).size(withAttributes: [.font: label.font!]).width)
    }

    override func layout() {
        appearance = NSAppearance(named: runtime.background.isDark ? .darkAqua : .aqua)
        super.layout()
        let height = label.fittingSize.height
        let inset = 9 - PaneCapsule.labelInset
        label.frame = NSRect(x: inset, y: (bounds.height - height) / 2, width: max(0, bounds.width - 2 * inset), height: height)
    }
}
