import AppKit
import KoModel
import PaneGeometry

final class FloatWindow: OwnerWindow {
    private static let style: NSWindow.StyleMask = [.titled, .closable, .resizable]
    static let barHeight = NSWindow.frameRect(forContentRect: .zero, styleMask: style).height
    private static let resizeEdge: CGFloat = 4
    private static let dockGap: CGFloat = 8
    private static let dockWidth: CGFloat = 34
    // The buttons, one letter of the title and the Dock button.
    static let minWidth: CGFloat = 124

    enum Position: Equatable {
        case layout
        case local(sent: Geometry)
        case awaitingMove(sent: Geometry)
        case awaitingDock(sent: Geometry)
    }

    let content = FloatContent()
    let dock = IconButton("pip.enter", "Dock Pane", size: 15, hoverStyle: .titlebar)
    private let dockBox = DockBox(frame: NSRect(x: 0, y: 0, width: FloatWindow.dockWidth, height: FloatWindow.barHeight))
    var position = Position.layout
    private var placed: (asked: CGRect, got: CGRect)?
    // False while our own call changes the frame.
    var movedBySystem: Bool { placed.map { $0.got != frame } ?? false }
    var contentFrame: CGRect { contentRect(forFrameRect: frame) }
    var becameKey: () -> Void = {}
    var hostedSheet: NSWindow? { super.attachedSheet }
    override var attachedSheet: NSWindow? { super.attachedSheet ?? (delegate as? WindowOwner)?.window.attachedSheet }

    init(owner: NSWindowDelegate?) {
        super.init(contentRect: .zero, styleMask: Self.style, backing: .buffered, defer: false, input: false)
        delegate = owner
        // AppKit puts a movable window back to its last user frame at each change of the Space.
        isMovable = false
        titlebarAppearsTransparent = true
        titlebarSeparatorStyle = .none
        tabbingMode = .disallowed
        animationBehavior = .none
        isRestorable = false
        isReleasedWhenClosed = false
        collectionBehavior = [.fullScreenAuxiliary, .participatesInCycle]
        content.isHidden = true
        contentView = content
        dock.frame = NSRect(x: 0, y: 5, width: 28, height: 22)
        dockBox.addSubview(dock)
        let accessory = NSTitlebarAccessoryViewController()
        accessory.view = dockBox
        accessory.layoutAttribute = .right
        addTitlebarAccessoryViewController(accessory)
        NotificationCenter.default.addObserver(self, selector: #selector(screensChanged), name: NSApplication.didChangeScreenParametersNotification, object: nil)
    }

    // The Dock hides no window; only the menu bar does.
    static func belowMenuBar(_ screen: CGRect, visible: CGRect) -> CGRect {
        CGRect(x: screen.minX, y: screen.minY, width: screen.width, height: visible.maxY - screen.minY)
    }

    // Only the part of the bar that can start a drag counts.
    static func barShows(_ frame: CGRect, on screens: [CGRect]) -> Bool {
        let bar = CGRect(x: frame.minX + resizeEdge, y: frame.maxY - barHeight, width: max(1, frame.width - 2 * resizeEdge - dockWidth), height: barHeight)
        return screens.contains { $0.intersects(bar) }
    }

    @objc private func screensChanged() {
        guard !Self.barShows(frame, on: NSScreen.screens.map { Self.belowMenuBar($0.frame, visible: $0.visibleFrame) }) else { return }
        setFrame(constrainFrameRect(frame, to: NSScreen.screens.first { $0.frame.intersects(frame) } ?? NSScreen.main), display: false)
    }

    override func sendEvent(_ event: NSEvent) {
        let bar = CGRect(x: Self.resizeEdge, y: frame.height - Self.barHeight, width: frame.width - 2 * Self.resizeEdge, height: Self.barHeight - Self.resizeEdge)
        if event.type == .leftMouseDown, attachedSheet == nil, let pane = content.pane, bar.contains(event.locationInWindow),
           !(content.superview?.hitTest(event.locationInWindow) is NSButton) {
            if event.modifierFlags.contains(.option), dock.isEnabled {
                makeKeyAndOrderFront(nil)
                content.logical?.beginDock(pane, event, clickDocks: false)
                return
            }
            let command = event.modifierFlags.contains(.command)
            if !command { content.logical?.pressedBar(pane, key: isKeyWindow) }
            if event.clickCount == 1 {
                if !command { makeKeyAndOrderFront(nil) }
                return performDrag(with: event)
            }
        }
        super.sendEvent(event)
    }

    override func becomeKey() {
        super.becomeKey()
        becameKey()
    }

    func place(_ asked: CGRect) -> Bool {
        let target = frameRect(forContentRect: asked)
        if let zoom = standardWindowButton(.zoomButton) {
            dockBox.isHidden = target.width - dockBox.frame.width + dock.frame.minX - zoom.convert(zoom.bounds, to: nil).maxX < Self.dockGap
        }
        if frame == target || placed.map({ $0 == (asked, frame) }) == true {
            placed = (asked, frame)
            return false
        }
        placed = nil
        setFrame(target, display: false)
        placed = (asked, frame)
        return true
    }

    @discardableResult
    func present(_ shown: Bool) -> Bool {
        guard content.isHidden == shown else { return false }
        content.isHidden = !shown
        if shown {
            // AppKit corrects the frame of a window as it shows.
            let before = placed
            placed = nil
            orderFront(nil)
            placed = before.map { ($0.asked, frame) }
        } else {
            withdraw()
        }
        return true
    }

    func raise() {
        if !content.isHidden { orderFront(nil) }
    }

    // A float can be main, so AppKit would give the key state to any window in front.
    private func withdraw() {
        let owner = delegate as? WindowOwner, key = isKeyWindow || hostedSheet?.isKeyWindow == true
        owner?.floatClosing(self)
        orderOut(nil)
        if key, let main = owner?.keyHeir, main.isVisible, main.isOnActiveSpace { main.makeKey() }
    }

    func detach() {
        withdraw()
        delegate = nil
        contentView = NSView()
        close()
    }

    private final class DockBox: NSView {
        override var mouseDownCanMoveWindow: Bool { false }
        override func hitTest(_ point: NSPoint) -> NSView? { !isHidden && frame.contains(point) ? subviews.first : nil }
    }
}

final class FloatContent: NSView {
    weak var logical: WindowView?
    var pane: PaneID?
    // `inLiveResize` is not documented during the end call.
    private(set) var resizing = false

    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }

    override func viewWillStartLiveResize() {
        super.viewWillStartLiveResize()
        resizing = true
        if let pane { logical?.beginResize(pane) }
    }

    override func viewDidEndLiveResize() {
        super.viewDidEndLiveResize()
        resizing = false
        logical?.resizeEnded()
    }

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53, logical?.cancelsDrag == true { logical?.cancelDrag() } else { super.keyDown(with: event) }
    }

    override func resetCursorRects() {
        guard let pane, let rects = logical?.floatCursorRects(pane) else { return }
        for (rect, cursor) in rects { addCursorRect(rect, cursor: cursor) }
    }
}
