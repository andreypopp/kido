import AppKit

final class RecordCover: InputShield {
    override var acceptsFirstResponder: Bool { true }
    override func keyDown(with event: NSEvent) {}
    override func keyUp(with event: NSEvent) {}
    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation { [] }

    private var images: [(NSView, NSImage)] = []

    init(over session: SessionView) {
        super.init(frame: session.frame)
        autoresizingMask = [.width, .height]
        wantsLayer = true
        clipsToBounds = true
        registerForDraggedTypes(session.retainedPanes.flatMap { pane in
            pane.registeredDraggedTypes + (pane.webviewView?.browser.registeredDraggedTypes ?? [])
        })
        session.superview?.addSubview(self, positioned: .above, relativeTo: session)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override func viewDidMoveToSuperview() {
        super.viewDidMoveToSuperview()
        if superview == nil { images.removeAll() }
    }

    func capture(_ session: SessionView, retry: Bool = true, done: @escaping () -> Void) {
        let panes = session.retainedPanes.filter { $0.window === window && !$0.isHiddenOrHasHiddenAncestor && !$0.visibleRect.isEmpty }
        let size = session.bounds.size
        var remaining = panes.count
        var finished = false
        let finish = { [weak self, weak session] in
            guard let self, let session, superview != nil, !finished else { return }
            finished = true
            if retry, size != session.bounds.size {
                images.removeAll()
                return capture(session, retry: false, done: done)
            }
            layer?.backgroundColor = session.runtime.background.cgColor.copy(alpha: 1)
            compose(session)
            images.removeAll()
            done()
        }
        guard !panes.isEmpty else { return finish() }
        for pane in panes {
            pane.captureContent { [weak self] view, image in
                guard let self, superview != nil, !finished else { return }
                if let view, let image { images.append((view, image)) }
                remaining -= 1
                if remaining == 0 { finish() }
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(300)) { finish() }
    }

    private func compose(_ session: SessionView) {
        guard !session.bounds.isEmpty, let bitmap = session.bitmapImageRepForCachingDisplay(in: session.bounds) else { return }
        var overlays: [NSImageView] = []
        defer { overlays.forEach { $0.removeFromSuperview() } }
        for (view, image) in images where view.window === window && !view.isHiddenOrHasHiddenAncestor {
            let overlay = NSImageView(frame: view.frame)
            overlay.image = image
            overlay.imageScaling = .scaleAxesIndependently
            view.superview?.addSubview(overlay, positioned: .above, relativeTo: view)
            overlays.append(overlay)
        }
        session.cacheDisplay(in: session.bounds, to: bitmap)
        let picture = CALayer()
        picture.frame = bounds
        picture.autoresizingMask = [.layerMaxXMargin, .layerMinYMargin]
        picture.contents = bitmap.cgImage
        layer?.addSublayer(picture)
    }
}
