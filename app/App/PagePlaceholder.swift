import AppKit

final class PagePlaceholder: NSView {
    enum State: Equatable { case blank, spinning, failed(String), disabled }
    private let title = NSTextField(wrappingLabelWithString: "")
    private let line = NSTextField(wrappingLabelWithString: "")
    private let reason = NSTextField(wrappingLabelWithString: "")
    private let button = NSButton(title: "", target: nil, action: nil)
    private let spinner = NSProgressIndicator()
    private var state: State?
    weak var pane: PaneView?
    var action: () -> Void = {}

    init() {
        super.init(frame: .zero)
        wantsLayer = true
        title.font = .systemFont(ofSize: 13, weight: .semibold)
        line.font = .systemFont(ofSize: 12)
        reason.font = .systemFont(ofSize: 12)
        for label in [title, line, reason] { label.alignment = .center; addSubview(label) }
        button.controlSize = .small
        button.font = .systemFont(ofSize: 12)
        button.bezelStyle = .rounded
        button.target = self
        button.action = #selector(invoke)
        addSubview(button)
        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.isDisplayedWhenStopped = false
        spinner.isHidden = true
        addSubview(spinner)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }
    override var nextResponder: NSResponder? {
        get { pane ?? super.nextResponder }
        set { super.nextResponder = newValue }
    }
    override func mouseDown(with event: NSEvent) {
        pane?.onSelect()
        window?.makeFirstResponder(self)
    }
    @objc private func invoke() { action() }

    func update(_ next: State, title text: String, background: NSColor) {
        title.stringValue = text
        layer?.backgroundColor = background.cgColor
        title.textColor = Chrome.ink
        line.textColor = if case .failed = next { Chrome.errorText } else { Chrome.inkSecondary }
        reason.textColor = Chrome.inkSecondary
        guard state != next else { return }
        spinner.stopAnimation(nil)
        spinner.isHidden = true
        state = next
        title.isHidden = false
        line.isHidden = false
        reason.isHidden = true
        button.isHidden = false
        switch next {
        case .blank, .spinning:
            title.isHidden = true
            line.isHidden = true
            button.isHidden = true
            if next == .spinning {
                spinner.isHidden = false
                spinner.startAnimation(nil)
            }
        case .failed(let message):
            line.stringValue = "The page did not load."
            reason.stringValue = message
            reason.isHidden = false
            button.title = "Reload"
        case .disabled:
            line.stringValue = "This pane shows a page, and pages are off in Kido's configuration."
            button.title = "Open Configuration"
        }
        needsLayout = true
    }

    func cancel() {
        state = nil
        spinner.stopAnimation(nil)
        spinner.isHidden = true
    }

    override func layout() {
        super.layout()
        let width = min(340, max(0, bounds.width - 32))
        let labels = [title, line, reason].filter { !$0.isHidden }
        var height: CGFloat = 0
        for label in labels {
            let size = label.cell?.cellSize(forBounds: NSRect(x: 0, y: 0, width: width, height: .greatestFiniteMagnitude)) ?? .zero
            label.frame = NSRect(x: (bounds.width - width) / 2, y: height, width: width, height: ceil(size.height))
            height += label.frame.height + 3
        }
        if !labels.isEmpty { height -= 3 }
        if !button.isHidden { button.sizeToFit(); height += button.frame.height + 12 }
        let top = (bounds.height - height) / 2
        for label in labels { label.frame.origin.y += top }
        button.frame.origin = NSPoint(x: (bounds.width - button.frame.width) / 2, y: top + height - button.frame.height)
        spinner.frame = NSRect(x: bounds.midX - 8, y: bounds.midY - 8, width: 16, height: 16)
    }
}
