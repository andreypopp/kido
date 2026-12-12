import AppKit
import CoreText

final class SidebarTextButton: ActionButton {
    enum Ink { case faint, secondary, ink, reconnect }
    enum VerticalAlignment { case inkCenter, capitalBaseline }
    var verticalAlignment = VerticalAlignment.capitalBaseline { didSet { needsDisplay = true } }
    var theme = Chrome.defaultTheme { didSet { if theme != oldValue { needsDisplay = true } } }
    var ink = Ink.faint { didSet { if ink != oldValue { needsDisplay = true } } }
    private var hovered = false
    private var cachedText: (title: String, font: NSFont, underlined: Bool, line: CTLine, bounds: CGRect)?
    private var text: (line: CTLine, bounds: CGRect) {
        let font = font ?? NSFont.systemFont(ofSize: 10)
        let underlined = ink == .reconnect
        if let cachedText, cachedText.title == title, cachedText.font == font, cachedText.underlined == underlined { return (cachedText.line, cachedText.bounds) }
        let line = CTLineCreateWithAttributedString(NSAttributedString(string: title, attributes: [.font: font, NSAttributedString.Key(kCTForegroundColorFromContextAttributeName as String): true, .underlineStyle: underlined ? NSUnderlineStyle.single.rawValue : 0]))
        let bounds = CTLineGetImageBounds(line, nil)
        cachedText = (title, font, underlined, line, bounds)
        return (line, bounds)
    }
    var textInk: CGRect { text.bounds }
    override var acceptsFirstResponder: Bool { false }
    override func draw(_ dirtyRect: NSRect) {
        guard let font, let context = NSGraphicsContext.current?.cgContext else { return }
        let color = switch ink { case .faint: hovered ? theme.ink : theme.faint; case .secondary: theme.secondary; case .ink: theme.ink; case .reconnect: theme.accent }
        let text = text
        let bounds = text.bounds
        let x = switch alignment { case .left: self.bounds.minX - bounds.minX; case .right: self.bounds.maxX - bounds.maxX; default: self.bounds.midX - bounds.midX }
        let offset = switch verticalAlignment { case .inkCenter: bounds.midY; case .capitalBaseline: font.capHeight / 2 }
        NSGraphicsContext.saveGraphicsState()
        defer { NSGraphicsContext.restoreGraphicsState() }
        context.setFillColor(color.cgColor)
        context.translateBy(x: x, y: self.bounds.midY + offset)
        context.scaleBy(x: 1, y: -1)
        context.textPosition = .zero
        CTLineDraw(text.line, context)
    }
    override func mouseEntered(with event: NSEvent) { hovered = true; needsDisplay = true }
    override func mouseExited(with event: NSEvent) { hovered = false; needsDisplay = true }
    override func updateTrackingAreas() {
        for area in trackingAreas { removeTrackingArea(area) }
        super.updateTrackingAreas()
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
    }
}
