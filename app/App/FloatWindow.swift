import AppKit
import KoModel
import PaneGeometry

struct CellPoint: Equatable {
    var x: Int
    var y: Int
}

final class FloatWindow: OwnerWindow {
    static let radius: CGFloat = 10
    static var margin: CGFloat { ceil(2 * Chrome.floatShadow.blur + abs(Chrome.floatShadow.offset)) }

    enum Position: Equatable {
        case layout
        case dragging(frame: CGRect, sent: CellPoint?)
        case awaitingMove(frame: CGRect, sent: CellPoint)
        case local(frame: CGRect, sent: CellPoint)
        case awaitingDock(frame: CGRect)
    }

    let content = FloatContent()
    var position = Position.layout
    var rect = CGRect.zero
    var becameKey: () -> Void = {}
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
    var hostedSheet: NSWindow? { super.attachedSheet }
    override var attachedSheet: NSWindow? { super.attachedSheet ?? (delegate as? WindowOwner)?.window.attachedSheet }

    init(owner: NSWindowDelegate?) {
        super.init(contentRect: .zero, styleMask: .borderless, backing: .buffered, defer: false, input: false)
        delegate = owner
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        isReleasedWhenClosed = false
        level = .normal
        collectionBehavior = [.fullScreenAuxiliary, .participatesInCycle]
        isExcludedFromWindowsMenu = false
        content.isHidden = true
        contentView = content
    }

    override func becomeKey() {
        super.becomeKey()
        becameKey()
    }

    override func makeFirstResponder(_ responder: NSResponder?) -> Bool {
        if case .dragging = position, responder !== content { return false }
        return super.makeFirstResponder(responder)
    }

    @discardableResult
    func present(_ shown: Bool) -> Bool {
        guard content.isHidden == shown else { return false }
        content.isHidden = !shown
        if shown {
            orderFront(nil)
        } else {
            (delegate as? WindowOwner)?.floatClosing(self)
            orderOut(nil)
        }
        return true
    }

    func raise() {
        if !content.isHidden { orderFront(nil) }
    }

    private static func handle(_ frame: CGRect) -> CGRect {
        let toolbar = PaneChrome.restingToolbar(.floating, width: frame.width)
        let grip = PaneToolbar.gripFrame.offsetBy(dx: toolbar.minX, dy: toolbar.minY).insetBy(dx: -8, dy: -8)
        let shown = CGRect(x: grip.minX, y: 0, width: grip.width, height: grip.maxY).intersection(CGRect(origin: .zero, size: frame.size))
        return CGRect(x: frame.minX + shown.minX, y: frame.maxY - shown.maxY, width: shown.width, height: shown.height)
    }

    static func reachable(_ frame: CGRect, screens: [(frame: CGRect, visible: CGRect)], fallback: CGRect?) -> CGRect {
        func most(_ rect: CGRect) -> CGRect? {
            screens.filter { $0.frame.intersects(rect) }.max {
                let a = rect.intersection($0.frame), b = rect.intersection($1.frame)
                return a.width * a.height < b.width * b.height
            }?.visible
        }
        let handle = handle(frame)
        guard let visible = most(handle) ?? most(frame) ?? fallback else { return frame }
        return frame.offsetBy(dx: min(max(handle.minX, visible.minX), visible.maxX - handle.width) - handle.minX,
                              dy: min(max(handle.minY, visible.minY), visible.maxY - handle.height) - handle.minY)
    }

    func detach() {
        (delegate as? WindowOwner)?.floatClosing(self)
        orderOut(nil)
        delegate = nil
        contentView = NSView()
        close()
    }
}

final class FloatContent: NSView {
    weak var logical: WindowView?
    var pane: PaneID?
    var chrome = CGRect.zero { didSet { handles.frame = chrome } }
    var grid = CGRect.zero
    let handles = FloatHandles()

    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }

    override init(frame: NSRect) {
        super.init(frame: frame)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .mouseMoved, .activeAlways, .inVisibleRect], owner: self))
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    func show(_ views: [NSView]) { subviews = views + [handles] }

    static func zones(_ r: CGRect) -> [(NSCursor.FrameResizePosition, CGRect)] {
        func square(_ x: CGFloat, _ y: CGFloat, in inside: CGFloat, out: CGFloat, _ dx: CGFloat, _ dy: CGFloat) -> CGRect {
            CGRect(x: dx > 0 ? x - inside : x - out, y: dy > 0 ? y - inside : y - out, width: inside + out, height: inside + out)
        }
        return [
            (.bottomRight, square(r.maxX, r.maxY, in: 12, out: 8, 1, 1)),
            (.topLeft, square(r.minX, r.minY, in: 6, out: 6, -1, -1)),
            (.topRight, square(r.maxX, r.minY, in: 6, out: 6, 1, -1)),
            (.bottomLeft, square(r.minX, r.maxY, in: 6, out: 6, -1, 1)),
            (.top, CGRect(x: r.minX, y: r.minY - 4, width: r.width, height: 8)),
            (.bottom, CGRect(x: r.minX, y: r.maxY - 4, width: r.width, height: 8)),
            (.left, CGRect(x: r.minX - 4, y: r.minY, width: 8, height: r.height)),
            (.right, CGRect(x: r.maxX - 4, y: r.minY, width: 8, height: r.height)),
        ]
    }

    static func zone(at point: NSPoint, in r: CGRect, grid: CGRect) -> NSCursor.FrameResizePosition? {
        grid.contains(point) ? nil : zones(r).first { $0.1.contains(point) }?.0
    }

    private func zone(_ point: NSPoint) -> NSCursor.FrameResizePosition? {
        logical == nil ? nil : Self.zone(at: point, in: chrome, grid: grid)
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        let local = convert(point, from: superview)
        guard !isHidden, bounds.contains(local) else { return nil }
        if zone(local) != nil { return self }
        return chrome.contains(local) ? super.hitTest(point) : nil
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func mouseDown(with event: NSEvent) {
        guard let pane, let edge = zone(convert(event.locationInWindow, from: nil)) else { return }
        logical?.beginEdgeResize(pane, edge, event)
    }
    override func mouseDragged(with event: NSEvent) { logical?.continueDrag(event) }
    override func mouseUp(with event: NSEvent) { logical?.continueDrag(event) }
    override func mouseEntered(with event: NSEvent) { mouseMoved(with: event) }
    override func mouseMoved(with event: NSEvent) {
        handles.show(chrome.insetBy(dx: -4, dy: -4).contains(convert(event.locationInWindow, from: nil)))
    }
    override func mouseExited(with event: NSEvent) { handles.show(false) }
    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53, logical?.cancelsDrag == true { logical?.cancelDrag() } else { super.keyDown(with: event) }
    }

    override func resetCursorRects() {
        guard let pane, let rects = logical?.floatCursorRects(pane) else { return }
        for (rect, cursor) in rects { addCursorRect(rect, cursor: cursor) }
    }
}

final class FloatHandles: NSView {
    private static let fade: TimeInterval = 0.12
    var foreground = NSColor.clear { didSet { needsLayout = true } }
    private let edge = CALayer()
    private let mark = CAShapeLayer()

    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        edge.cornerRadius = FloatWindow.radius
        mark.opacity = 0
        mark.fillColor = nil
        mark.lineWidth = 1
        layer?.addSublayer(edge)
        layer?.addSublayer(mark)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsLayout = true
    }
    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        needsLayout = true
    }

    override func layout() {
        super.layout()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        effectiveAppearance.performAsCurrentDrawingAppearance {
            edge.borderColor = Chrome.hairline.cgColor
            mark.strokeColor = Chrome.floatCornerMark(foreground).cgColor
        }
        edge.borderWidth = 1 / (window?.backingScaleFactor ?? 2)
        edge.frame = bounds
        mark.frame = bounds
        let corner = CGPoint(x: bounds.maxX - 3, y: bounds.maxY - 3), path = CGMutablePath()
        for length in [CGFloat(8), 4] {
            path.move(to: CGPoint(x: corner.x - length, y: corner.y))
            path.addLine(to: CGPoint(x: corner.x, y: corner.y - length))
        }
        mark.path = path
        CATransaction.commit()
    }

    func show(_ on: Bool) {
        let target: Float = on ? 1 : 0
        guard mark.opacity != target else { return }
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = mark.presentation()?.opacity ?? mark.opacity
        fade.toValue = target
        fade.duration = Self.fade
        mark.opacity = target
        mark.add(fade, forKey: "fade")
    }

    #if KIDO_VISUAL
    var marked: Bool { mark.opacity > 0 }
    #endif
}
