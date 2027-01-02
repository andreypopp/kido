import AppKit

class MouseButton: NSButton {
    private var selectingWithMouse = false
    override var acceptsFirstResponder: Bool {
        !selectingWithMouse && NSApp.currentEvent?.type != .leftMouseDown && super.acceptsFirstResponder
    }
    override func mouseDown(with event: NSEvent) {
        selectingWithMouse = true
        defer { selectingWithMouse = false }
        super.mouseDown(with: event)
    }
}

class ActionButton: MouseButton {
    var invoke: () -> Void = {}
    override var isFlipped: Bool { true }
    init() {
        super.init(frame: .zero)
        title = ""
        isBordered = false
        focusRingType = .none
        (cell as? NSButtonCell)?.highlightsBy = []
        target = self
        action = #selector(activate)
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
    @objc private func activate() { invoke() }
    override func resetCursorRects() { addCursorRect(bounds, cursor: .pointingHand) }
}

final class IconButton: MouseButton {
    static let sidebarSymbols = NSImage.SymbolConfiguration(pointSize: 20, weight: .regular, scale: .small)
    var invoke: () -> Void = {}
    var press: ((NSEvent) -> Void)?
    var acceptsFirstClick = true
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { acceptsFirstClick && super.acceptsFirstMouse(for: event) }
    enum HoverStyle { case iconOnly, background, close, text, titlebar }
    private let hoverStyle: HoverStyle
    private var hovered = false

    init(_ symbol: String, _ label: String, size: CGFloat? = nil, hoverStyle: HoverStyle = .background) {
        self.hoverStyle = hoverStyle
        super.init(frame: .zero)
        cell = ToolbarIconCell()
        image = NSImage(systemSymbolName: symbol, accessibilityDescription: label)?
            .withSymbolConfiguration(size.map { .init(pointSize: $0, weight: .regular, scale: .medium) } ?? Self.sidebarSymbols)
        toolTip = label
        setAccessibilityLabel(label)
        isBordered = false
        if hoverStyle == .iconOnly || hoverStyle == .close { focusRingType = .none }
        if hoverStyle == .iconOnly || hoverStyle == .close || hoverStyle == .titlebar { (cell as? NSButtonCell)?.highlightsBy = [] }
        imagePosition = hoverStyle == .text ? .noImage : .imageOnly
        (cell as? NSButtonCell)?.imageDimsWhenDisabled = false
        updateHover()
        target = self
        action = #selector(invokeAction)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
    override var acceptsFirstResponder: Bool { press != nil || super.acceptsFirstResponder }
    override var isEnabled: Bool { didSet { alphaValue = isEnabled ? 1 : Chrome.disabledIconAlpha } }
    private var radius: CGFloat { hoverStyle == .close ? 4 : hoverStyle == .titlebar ? 6 : 8 }
    override func drawFocusRingMask() { NSBezierPath(roundedRect: bounds, xRadius: radius, yRadius: radius).fill() }
    @objc private func invokeAction() { invoke() }
    override func mouseDown(with event: NSEvent) {
        if let press { window?.makeFirstResponder(self); press(event) } else { super.mouseDown(with: event) }
    }
    override func mouseDragged(with event: NSEvent) {
        if let press { press(event) } else { super.mouseDragged(with: event) }
    }
    override func mouseUp(with event: NSEvent) {
        if let press { press(event) } else { super.mouseUp(with: event) }
    }
    override func keyDown(with event: NSEvent) {
        if let press, event.keyCode == 53 { press(event) } else { super.keyDown(with: event) }
    }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        updateHover()
    }
    override func mouseEntered(with event: NSEvent) { hovered = true; updateHover() }
    override func mouseExited(with event: NSEvent) { hovered = false; updateHover() }
    private final class ToolbarIconCell: NSButtonCell {
        override func hitTest(for event: NSEvent, in cellFrame: NSRect, of controlView: NSView) -> NSCell.HitResult {
            isEnabled && cellFrame.contains(controlView.convert(event.locationInWindow, from: nil)) ? [.contentArea, .trackableArea] : []
        }
    }
    override func draw(_ dirtyRect: NSRect) {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            if (hovered || hoverStyle == .titlebar && isHighlighted) && isEnabled && hoverStyle != .iconOnly {
                let fill = switch hoverStyle {
                case .close: Chrome.closeHover
                case .titlebar: isHighlighted ? Chrome.titlebarPressed : Chrome.titlebarHover
                default: Chrome.iconHover
                }
                fill.setFill()
                NSBezierPath(roundedRect: bounds, xRadius: radius, yRadius: radius).fill()
            }
            super.draw(dirtyRect)
        }
    }
    private func updateHover() {
        contentTintColor = hoverStyle == .text ? Chrome.linkText : hovered ? Chrome.ink : Chrome.inkSecondary
        needsDisplay = true
    }
}
