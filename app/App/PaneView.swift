import AppKit
import KoClientKit
import os
import GhosttyKit
import IOSurface
import KoClient
import PaneGeometry
import KoModel
import SidebarFeed
import WebKit

private final class TerminalView: NSView {
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

private final class Overlay: PaneCapsule {
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

// The surface's size. The grid belongs to the view's decoder thread, which hands it over when it
// applies a resize or a restore. The cell and the pixels belong to main: a font, scale or config change
// refreshes them, and the fork keeps the surface's grid where the server put it.
struct SurfaceGeometry {
    private(set) var columns: UInt16
    private(set) var rows: UInt16
    private(set) var pixels: (width: UInt32, height: UInt32)
    private(set) var cell: (width: UInt32, height: UInt32)

    init(_ size: ghostty_surface_size_s) {
        columns = size.columns
        rows = size.rows
        pixels = (size.width_px, size.height_px)
        cell = (size.cell_width_px, size.cell_height_px)
    }

    mutating func handOver(columns: UInt16, rows: UInt16) {
        self.columns = columns
        self.rows = rows
    }

    mutating func refreshCell(_ size: ghostty_surface_size_s) {
        pixels = (size.width_px, size.height_px)
        cell = (size.cell_width_px, size.cell_height_px)
    }
}

final class PaneView: NSView, @preconcurrency NSTextInputClient, NSMenuItemValidation {
    func validateMenuItem(_ item: NSMenuItem) -> Bool { acceptsKeyInput && !isHiddenOrHasHiddenAncestor && canPerformMenuItem(item) }

    func canPerformMenuItem(_ item: NSMenuItem) -> Bool {
        guard (window as? OwnerWindow)?.covered != true, CommandScope(item).isAvailable else { return false }
        return switch item.action {
        case #selector(promptSelectionItem(_:)):
            switch webviewView?.composerAction {
            case .focus, .quote: true
            case .prompt, .promptQuote, nil: canPrompt()
            }
        case #selector(copySelectionItem(_:)), #selector(NSText.copy(_:)): hasSelection
        case #selector(NSText.selectAll(_:)), #selector(NSText.paste(_:)): copyMode == nil
        case #selector(reloadPage(_:)): webviewView != nil
        case #selector(resumePage(_:)): webviewView?.resumable == true
        case #selector(toggleCopyMode(_:)): if case .terminal = paneContent { !webviewFocused } else { false }
        case #selector(runCommand(_:)):
            if case .forceClose? = item.representedObject as? PaneCommand {
                (window?.delegate as? WindowOwner)?.projection.items[pane]?.item.pane.rootCloseable == true
            } else if case .zoom? = item.representedObject as? PaneCommand { canZoom() } else if case .float? = item.representedObject as? PaneCommand { floatState().flatMap { $0.isEnabled ? $0.title : nil }.map { item.title = $0 } != nil } else { true }
        case #selector(showFind(_:)), #selector(findNext(_:)), #selector(findPrevious(_:)): true
        default: false
        }
    }

    #if KIDO_VISUAL
    var visualScale: CGFloat?
    var visualKeyUps = 0
    var visualEventMonitor: ((NSEvent) -> NSEvent?)?
    var visualKeyEvents = 0
    var visualBindingQueries = 0
    var visualBindingActions = 0
    var visualTextInputs = 0
    var visualMenuCommands = 0
    @MainActor static var pasteEventTimeout: TimeInterval = 30
    @MainActor static var clipboardTimeout: TimeInterval = 8
    @MainActor static var copyEntryTimeout: TimeInterval = 2
    #else
    static let pasteEventTimeout: TimeInterval = 30
    static let clipboardTimeout: TimeInterval = 8
    static let copyEntryTimeout: TimeInterval = 2
    #endif

    nonisolated var pane: PaneID { callbackContext.pane }
    let born = DispatchTime.now()
    nonisolated private let callbackContext: CallbackContext
    nonisolated var host: Host { callbackContext.host }
    var onURL: (String) -> Void = { _ in }
    var recordSelected: (String) -> Void = { _ in }
    var recordChanged: () -> Void = {}
    var pageMoved: () -> Void = {}
    var wantedRecord: () -> String? = { nil }
    var recordPick: () -> WebviewPaneView.RecordPick? = { nil }
    var pageChanged: () -> Void = {}
    var onSelect: () -> Void = {}
    var onCellChange: () -> Void = {}
    var onFontChange: (Float) -> Void = { _ in }
    var onFontAction: (SessionMetric.FontAction) -> Bool = { _ in false }
    var onCommand: (PaneCommand) -> Void = { _ in }
    var floatState: () -> PaneFloatState? = { nil }
    var canZoom: () -> Bool = { false }
    var rowTitle: (PaneID) -> String = { $0.description }
    var onCapsuleChange: () -> Void = {}
    var find: PaneFind? { didSet { needsLayout = true; onCapsuleChange() } }
    private(set) var pausedCapsule: PausedCapsule? { didSet { needsLayout = true; onCapsuleChange() } }

    func showPaused(by name: String?) {
        guard let name else {
            guard let capsule = pausedCapsule else { return }
            capsule.removeFromSuperview()
            pausedCapsule = nil
            return
        }
        if let pausedCapsule { pausedCapsule.name = name }
        else { pausedCapsule = PausedCapsule(self, runtime: runtime, name: name) { [weak self] in self?.resumePage() } }
    }
    var canPrompt: () -> Bool = { false }
    var selectionQuote: String? { hasSelection ? readSelection() : nil }
    var promptMenuTitle: String {
        switch webviewView?.composerAction {
        case .quote: "Quote Selection"
        case .focus: "Focus Composer"
        case .prompt: "Prompt…"
        case .promptQuote: "Prompt with Selection…"
        case nil: hasSelection ? "Prompt with Selection…" : "Prompt…"
        }
    }
    var onPrompt: (PaneView, String?, KoSchema.PromptTarget?) -> Void = { _, _, _ in }
    private static let initialFrame = NSRect(x: 0, y: 0, width: 800, height: 600)
    @MainActor final class CallbackContext {
        nonisolated let host: Host
        nonisolated let pane: PaneID
        weak var owner: PaneView?
        init(host: Host, pane: PaneID) { self.host = host; self.pane = pane }
    }
    @MainActor final class TerminalContent {
        // Ghostty's threads call the runtime unretained until ghostty_surface_free returns.
        private let runtime: GhosttyRuntime
        nonisolated(unsafe) let surface: ghostty_surface_t
        nonisolated let context: CallbackContext
        nonisolated fileprivate let outputUpdate = OSAllocatedUnfairLock(initialState: OutputState())
        nonisolated let target = OSAllocatedUnfairLock<Double?>(initialState: nil)
        nonisolated let scrolling = DispatchQueue(label: "kido.scroll", qos: .userInteractive)
        nonisolated let viewport = OSAllocatedUnfairLock(initialState: 0)
        nonisolated let scrollIntent = OSAllocatedUnfairLock(initialState: 0)
        #if KIDO_VISUAL
        nonisolated let decodedBytes = OSAllocatedUnfairLock(initialState: 0)
        nonisolated let visualDropped = OSAllocatedUnfairLock(initialState: 0)
        nonisolated(unsafe) var visualAfterScrollerCapture: (@Sendable () -> Void)?
        #endif
        nonisolated let feed = OSAllocatedUnfairLock(initialState: (freeze: Freeze.off, parsing: 0, dirty: false))
        fileprivate let backing = TerminalView(frame: PaneView.initialFrame)
        // The surface's size as main knows it: layout never reads the surface while the decoder may write it.
        var geometry: SurfaceGeometry
        private var attachment: (id: UUID, view: KoView)?
        var view: KoView? { attachment?.view }
        var images: PaneImages?
        var restoring = false
        private var inputFailure: ko_code?
        private var keptInput = KeptInput()
        private var inputDeadline: Task<Void, Never>?
        fileprivate var reconnecting: String? { keptInput.capsule }
        private var imageLimit: UInt64?
        var page: WebviewPaneView?
        var presented = (visible: true, realized: true)
        var resizeIntent = false
        var surfaceFocus: Bool?
        #if KIDO_VISUAL
        private var renderSequence: UInt64 = 0
        private var visualFrames: [UInt64: (ghostty_render_presentation_status_e) -> Void] = [:]
        #endif
        init?(runtime: GhosttyRuntime, font: Float, scale: CGFloat, context: CallbackContext) {
            self.runtime = runtime
            self.context = context
            var config = ghostty_surface_config_new()
            let this = Unmanaged.passUnretained(context).toOpaque()
            config.userdata = this
            config.platform_tag = GHOSTTY_PLATFORM_MACOS
            config.platform = ghostty_platform_u(macos: ghostty_platform_macos_s(nsview: Unmanaged.passUnretained(backing).toOpaque()))
            config.scale_factor = Double(scale)
            config.font_size = font
            config.io_mode = GHOSTTY_SURFACE_IO_MANUAL_MIRROR
            config.kitty_clipboard = false
            config.kitty_image_media = GHOSTTY_IMAGE_MEDIA_DIRECT
            config.io_write_userdata = this
            // Called on the reader or Ghostty's IO thread; a strong reference
            // taken there could be the view's last.
            config.io_write_cb = { userdata, bytes, count in
                guard count > 0 else { return }
                let data = Data(bytes: bytes, count: Int(count))
                PaneView.onMain(userdata) { pane in
                    switch pane.paneContent { case .terminal(let terminal): terminal.sendInput(data, owner: pane); case .page: break }
                }
            }
            guard let surface = ghostty_surface_new(runtime.app, &config) else { return nil }

            self.surface = surface
            geometry = SurfaceGeometry(ghostty_surface_size(surface))
        }
        nonisolated func scrollPosition() -> ScrollPosition {
            var value = ghostty_surface_scrollbar_s()
            _ = ghostty_surface_scrollbar(surface, &value)
            return ScrollPosition(retainedHistoryRows: max(0, Int(value.total) - Int(value.len)), offset: Int(value.offset), rows: Int(value.len))
        }

        nonisolated func scrollPosition(distance: Double) -> (position: ScrollPosition, viewportDelta: Int)? {
            var value = ghostty_surface_scrollbar_s()
            guard ghostty_surface_scrollbar(surface, &value) else { return nil }
            for attempt in 0..<3 {
                let top = max(0, Double(value.total - value.len) - distance)
                let row = floor(top)
                let pixels = Float(top - row) * Float(ghostty_surface_size(surface).cell_height_px)
                var delta: Int64 = 0
                if ghostty_surface_scroll_to_row_pixel_if_revision(surface, UInt64(row), pixels, value.row_space_revision, &value, &delta) {
                    debug("scroll-apply pane=\(context.pane) time=\(CACurrentMediaTime()) distance=\(distance) row=\(value.offset) pixel=\(pixels) goal=\(scrollDistance ?? distance) history=\(value.total - value.len)")
                    return (ScrollPosition(retainedHistoryRows: max(0, Int(value.total) - Int(value.len)), offset: Int(value.offset), rows: Int(value.len)), Int(delta))
                }
                guard attempt < 2, ghostty_surface_scrollbar(surface, &value) else { return nil }
            }
            return nil
        }

        nonisolated func scroll(to row: Int) {
            var value = ghostty_surface_scrollbar_s()
            clearScrollTarget()
            guard ghostty_surface_scrollbar(surface, &value) else { return }
            var delta: Int64 = 0
            _ = ghostty_surface_scroll_to_row_pixel_if_revision(surface, UInt64(row), 0, value.row_space_revision, &value, &delta)
        }

        nonisolated var scrollTarget: Int? { target.withLock { $0.map { Int($0.rounded(.up)) } } }
        nonisolated var scrollDistance: Double? { target.withLock { $0 } }
        nonisolated var scrollRevision: Int { scrollIntent.withLock { $0 } }
        @discardableResult nonisolated func invalidateScroll() -> Int { scrollIntent.withLock { $0 += 1; return $0 } }
        nonisolated func clearScrollTarget() { target.withLock { $0 = nil } }

        @discardableResult nonisolated func process(_ bytes: UnsafeRawBufferPointer) -> Bool {
            let admitted = feed.withLock { state in
                guard state.freeze == .off else { state.dirty = true; return false }
                state.parsing += 1
                return true
            }
            guard admitted else {
                #if KIDO_VISUAL
                let count = bytes.count
                visualDropped.withLock { $0 += count }
                #endif
                return false
            }
            return scrolling.sync {
                let pinned = viewport.withLock { adjustment in
                    scrollDistance.map { $0 > 0 } == true ? (scrollPosition(), adjustment) : nil
                }
                if let base = bytes.baseAddress {
                    ghostty_surface_process_output(surface, base.assumingMemoryBound(to: CChar.self), UInt(bytes.count))
                }
                if let (pinned, before) = pinned {
                    viewport.withLock { adjustment in
                        let position = scrollPosition()
                        let delta = (position.retainedHistoryRows - position.offset) - (pinned.retainedHistoryRows - pinned.offset) - (adjustment - before)
                        target.withLock {
                            if let distance = $0, distance > 0 { $0 = max(0, distance + Double(delta)) }
                        }
                    }
                }
                #if KIDO_VISUAL
                let count = bytes.count
                decodedBytes.withLock { $0 += count }
                #endif
                publishOutputUpdate(completed: 1)
                return true
            }
        }

        func refreshCell(owner: PaneView) {
            geometry.refreshCell(ghostty_surface_size(surface))
            owner.needsLayout = true
        }

        nonisolated func publishOutputUpdate(completed: Int) {
            outputUpdate.withLock { $0.requested = false }
            let update = OutputUpdate(position: scrollPosition(), alternate: ghostty_surface_is_alternate_screen(surface), captured: ghostty_surface_mouse_captured(surface))
            #if KIDO_VISUAL
            visualAfterScrollerCapture?()
            #endif
            let post = outputUpdate.withLock { state in
                let post = state.latest == nil
                state.latest = update
                state.completed += completed
                if completed == 0 { state.capturing = false }
                return post
            }
            if post { PaneView.onMain(Unmanaged.passUnretained(context).toOpaque()) { self.applyOutputUpdate(paneView: $0) } }
        }


        func sendInput(_ data: Data, owner: PaneView) {
            guard owner.acceptingInput else { return inputFailed(KO_ERR_REFUSED) }
            #if KIDO_VISUAL
            if let input = owner.visualInput { return input(data) }
            owner.visualSent.append(data)
            #endif
            let now = ContinuousClock.now
            var offer = keptInput.offer(data, now: now)
            if offer == .send {
                guard let view else { return inputFailed(KO_ERR_CLOSED) }
                do {
                    try view.text(data)
                    inputFailure = nil
                    return
                } catch let error as KoError where error.code == KO_ERR_CLOSED {
                    let now = ContinuousClock.now
                    inputLinkDown(now: now, owner: owner)
                    offer = keptInput.offer(data, now: now)
                } catch {
                    inputFailed((error as? KoError)?.code ?? KO_ERR_IO)
                    return
                }
            }
            if offer == .refuse(beep: true) { owner.beep() }
            owner.refreshReconnect()
        }

        fileprivate func inputOpening(owner: PaneView) {
            let now = ContinuousClock.now
            keptInput = KeptInput(openingAt: now)
            armInputDeadline(now: now, owner: owner)
            owner.refreshReconnect()
        }

        private func inputLinkDown(now: ContinuousClock.Instant, owner: PaneView) {
            guard keptInput.linkDown(now: now) else { return }
            armInputDeadline(now: now, owner: owner)
        }

        private func armInputDeadline(now: ContinuousClock.Instant, owner: PaneView) {
            inputDeadline?.cancel()
            inputDeadline = Task { [weak self, weak owner] in
                do { try await Task.sleep(until: now + KeptInput.duration, clock: .continuous) }
                catch { return }
                self?.keptInput.expired(now: .now)
                self?.inputDeadline = nil
                owner?.refreshReconnect()
            }
        }

        func attach(_ client: KoClient, owner: PaneView) {
            guard view == nil else { return }
            restoring = true
            if let limit = client.kittyImagesMaxBytes, limit != imageLimit {
                imageLimit = limit
                applyConfig(owner: owner)
                let font = ghostty_surface_font_size(surface)
                if font > 0 { setFontSize(font) }
            }
            let pane = context.pane
            let images = PaneImages(surface: surface, local: context.host == .local, fetches: client.imageFetches) { image, frame, generation, acceptShm in
                try client.image(pane: pane, image: image, frame: frame, generation: generation, acceptShm: acceptShm)
            }
            self.images?.stop()
            self.images = images
            let hooks = KoViewHooks(bytes: { [self] bytes in process(bytes) }, afterFeed: { [weak owner, self] item in
                if item.kind == Int32(KO_FEED_BYTES) { images.surfaceChanged() }
                guard item.kind == Int32(KO_FEED_RESIZE) else { return }
                let size = ghostty_surface_size(surface)
                DispatchQueue.main.async {
                    self.geometry.handOver(columns: size.columns, rows: size.rows)
                    owner?.refreshCell()
                    owner?.endCopy()
                    owner?.refreshScroller()
                }
            }, afterRestore: { [weak owner, self] _ in
                images.surfaceChanged()
                let size = ghostty_surface_size(surface)
                DispatchQueue.main.async {
                    self.geometry.handOver(columns: size.columns, rows: size.rows)
                    owner?.refreshCell()
                }
            })
            do {
                let id = UUID()
                let view = try client.openView(pane: pane, surface: surface, hooks: hooks) { [weak owner, self] event in
                    guard let owner, attachment?.id == id else { return }
                    viewEvent(event, owner: owner)
                }
                attachment = (id, view)
                inputOpening(owner: owner)
            } catch {
                restoring = false
                note("view of \(pane) did not open: \(error)")
            }
        }

        // ko_view_close waits for a restore or a feed that runs, so it runs on a utility queue; the
        // surface stays alive until it returned.
        func detach(owner: PaneView?, closed: Bool = false) {
            guard let view else { return }
            attachment = nil
            inputDeadline?.cancel()
            inputDeadline = nil
            if closed { keptInput.close() } else { keptInput = KeptInput() }
            owner?.refreshReconnect()
            restoring = false
            DispatchQueue.global(qos: .utility).async { [self, owner] in
                view.close()
                DispatchQueue.main.async { _ = self; _ = owner }
            }
        }

        private func inputFailed(_ code: ko_code) {
            guard inputFailure != code else { return }
            inputFailure = code
            let reason = code == KO_ERR_CLOSED ? "view closed" : String(cString: ko_code_message(Int32(code.rawValue)))
            note("input to \(context.pane) dropped: \(reason)")
        }

        fileprivate func viewEvent(_ event: KoViewEvent, owner: PaneView) {
            guard let view else { return }
            let pane = context.pane
            switch event {
            case .restored(let generation, let result):
                note("view of \(pane) restored generation=\(generation) result=\(result.rawValue)")
                #if KIDO_VISUAL
                owner.visualRestores += 1
                #endif
                restoring = false
                if result != GHOSTTY_SNAPSHOT_RESTORE_OK { note("restore of \(pane) ended with \(result.rawValue)") }
                owner.refreshScroller()
                queueScroll(paneView: owner)
                completeEntry(paneView: owner)
                owner.needsLayout = true
            case .closed(_, let message):
                note("view of \(pane) closed: \(message)")
                detach(owner: owner, closed: true)
            case .link(let code, let message):
                let now = ContinuousClock.now
                if code == KO_OK {
                    var linked = keptInput
                    let bytes = linked.linkUp(now: now)
                    inputFailure = nil
                    if !bytes.isEmpty, owner.acceptingInput {
                        do { try view.text(bytes) }
                        catch let error as KoError where error.code == KO_ERR_CLOSED {
                            keptInput.flushClosed()
                            return
                        }
                        catch { inputFailed((error as? KoError)?.code ?? KO_ERR_IO) }
                    }
                    keptInput = linked
                    inputDeadline?.cancel()
                    inputDeadline = nil
                    owner.refreshReconnect()
                    note("view of \(pane) up")
                } else {
                    inputLinkDown(now: now, owner: owner)
                    note("view of \(pane) lost: \(message)")
                }
            }
        }

        func setFontSize(_ points: Float) {
            let action = "set_font_size:\(points)"
            _ = ghostty_surface_binding_action(surface, action, UInt(action.utf8.count))
        }

        private func applyConfig(owner: PaneView) {
            guard let config = ghostty_config_clone(owner.runtime.config) else { return }
            var text = ""
            if owner.transparentPaper { text += "background-opacity = 0\nbackground-opacity-cells = false\n" }
            if let imageLimit { text += "image-storage-limit = \(min(imageLimit, UInt64(UInt32.max)))\n" }
            if !text.isEmpty {
                ghostty_config_load_string(config, text, UInt(text.utf8.count), "/kido-pane")
                ghostty_config_finalize(config)
            }
            ghostty_surface_update_config(surface, config)
            ghostty_config_free(config)
        }

        func reloadConfig(font: Float?, owner: PaneView) {
            owner.reflow { [weak self, weak owner] in
                guard let self, let owner else { return }
                self.applyConfig(owner: owner)
                if let font { self.setFontSize(font) }
            }
        }

        var installedSurface: IOSurfaceRef? {
            for layer in [backing.layer].compactMap({ $0 }) + (backing.layer?.sublayers ?? []) {
                guard let contents = layer.contents, CFGetTypeID(contents as CFTypeRef) == IOSurfaceGetTypeID() else { continue }
                return (contents as! IOSurfaceRef)
            }
            return nil
        }

        var installedPixels: CGSize? { installedSurface.map { CGSize(width: IOSurfaceGetWidth($0), height: IOSurfaceGetHeight($0)) } }

        func resizeDebug(owner: PaneView) -> String {
            let size = ghostty_surface_size(surface)
            let io = installedPixels.map { "\(Int($0.width))x\(Int($0.height))" } ?? "none"
            return "frame=\(owner.frame) grid=\(size.columns)x\(size.rows) inset=\((renderInsets.top * owner.contentScale).rounded())px visible=\(presented.visible) io=\(io)"
        }

        func setSurfaceFocus(_ focused: Bool, owner: PaneView) {
            guard !owner.disposed, surfaceFocus != focused else { return }
            surfaceFocus = focused
            ghostty_surface_set_focus(surface, focused)
        }

        func beginResizeIntent(gesture: Bool, owner: PaneView) {
            owner.endCopy()
            if gesture { resizeIntent = true }
            owner.snapScroll()
        }

        func endResizeIntent(owner: PaneView) {
            resizeIntent = false
            presentScroll()
        }

        func present(owner: PaneView) {
            if owner.isHiddenOrHasHiddenAncestor || owner.window == nil { owner.endCopy() }
            if let id = owner.window?.screen?.displayID { ghostty_surface_set_display_id(surface, id) }
            let hidden = owner.isHiddenOrHasHiddenAncestor
            var visible = owner.window?.occlusionState.contains(.visible) == true
            #if KIDO_VISUAL
            visible = visible || PaneView.renderOffscreen
            #endif
            let next = (visible: !hidden && visible, realized: !hidden)
            if next.realized != presented.realized { _ = ghostty_surface_set_renderer_realized(surface, next.realized) }
            if next.visible != presented.visible { ghostty_surface_set_occlusion(surface, next.visible) }
            presented = next
            queueScroll(paneView: owner)
        }

        func changeBacking(owner: PaneView) {
            owner.snapScroll()
            let scale = owner.contentScale
            owner.reflow { [weak owner, weak self] in
                guard let self, let owner else { return }
                ghostty_surface_set_content_scale(self.surface, scale, scale)
                owner.surfaceScale = scale
                owner.onCellChange()
            }
            ghostty_surface_set_render_insets(surface, UInt32((renderInsets.top * scale).rounded()), UInt32((renderInsets.bottom * scale).rounded()))
        }

        func rendered(_ token: UInt64, status: ghostty_render_presentation_status_e) {
            #if KIDO_VISUAL
            visualFrames.removeValue(forKey: token)?(status)
            #endif
        }

        #if KIDO_VISUAL
        func visualFrame(_ completion: @escaping (ghostty_render_presentation_status_e) -> Void) {
            renderSequence += 1
            let token = renderSequence
            visualFrames[token] = completion
            if !ghostty_surface_request_render_with_token(surface, token) { visualFrames.removeValue(forKey: token)?(GHOSTTY_RENDER_PRESENTATION_BACKEND_FAILED) }
        }
        #endif
        nonisolated static func renderedImage(_ io: IOSurfaceRef) -> CGImage? {
            guard let pixels = renderedPixels(io),
                  let provider = CGDataProvider(data: pixels as CFData), let space = CGColorSpace(name: CGColorSpace.displayP3) else { return nil }
            return CGImage(width: IOSurfaceGetWidth(io), height: IOSurfaceGetHeight(io), bitsPerComponent: 8, bitsPerPixel: 32,
                bytesPerRow: IOSurfaceGetWidth(io) * 4, space: space,
                bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedFirst.rawValue).union(.byteOrder32Little),
                provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
        }
        nonisolated static func renderedPixels(_ io: IOSurfaceRef) -> Data? {
            guard IOSurfaceLock(io, .readOnly, nil) == kIOReturnSuccess else { return nil }
            defer { IOSurfaceUnlock(io, .readOnly, nil) }
            let base = IOSurfaceGetBaseAddress(io), stride = IOSurfaceGetBytesPerRow(io)
            let width = IOSurfaceGetWidth(io) * 4, height = IOSurfaceGetHeight(io)
            var data = Data(capacity: width * height)
            for row in 0..<height {
                data.append(base.advanced(by: row * stride).assumingMemoryBound(to: UInt8.self), count: width)
            }
            return data
        }

        let scroller = PaneScroller()
        private(set) var copyMode: CopyMode?
        fileprivate var mouseDrag: MouseDrag?
        fileprivate var leftGesture: LeftGesture?
        var dragPoint: NSPoint?
        var autoscroll: Timer?
        var copyFind: (query: String?, older: Bool) = (nil, true)
        var copyingLines = false
        var alternate = false
        private(set) var renderInsets = PaneLayout.RenderInsets()
        var mouseShape = GHOSTTY_MOUSE_SHAPE_TEXT
        var contentHover = false
        var pressed: Set<Int> = []
        fileprivate var scrollGeometry = ScrollGeometry()
        var scrollPresentation = (position: ScrollPosition(retainedHistoryRows: 0, offset: 0, rows: 1), distance: Optional<Double>.none, revision: 0)
        var suppressMomentum = false
        var scrollPending: Int?
        var scrollRender = false
        var wheelRemainder = 0.0
        var wheelOwner: ghostty_wheel_disposition_e?
        var rowHeight: CGFloat = 1
        var paste: (alert: NSAlert, state: UnsafeMutableRawPointer)?
        var clipboard: (read: KoClipboardRead, timeout: DispatchWorkItem?, deadline: DispatchTime)?
        var pasteEvent: (changeCount: Int, deadline: DispatchTime, text: String?)?
        var acceptingInput = true
        var markedText = NSMutableAttributedString()
        var webviewInterruptKey: UInt16?
        var keyTextAccumulator: [String]?
        var lastPerformKeyEvent: TimeInterval?
        var pasting: String?
        var clipboardOnTime: Bool { clipboard.map { DispatchTime.now() < $0.deadline } ?? false }
        var hasSelection: Bool {
            guard ghostty_surface_has_selection(surface) else { return false }
            if case .cursor = copyMode { return false }
            if case .entering = copyMode { return false }
            return true
        }
        private var entering: Bool {
            if case .entering = copyMode { return true }
            return false
        }

        func setRenderInsets(_ insets: PaneLayout.RenderInsets, paneView: PaneView) {
            guard renderInsets != insets else { return }
            renderInsets = insets
            ghostty_surface_set_render_insets(surface, UInt32((insets.top * paneView.contentScale).rounded()), UInt32((insets.bottom * paneView.contentScale).rounded()))
        }

        func closePaste() {
            guard let paste else { return }
            self.paste = nil
            complete(paste.state, "")
            paste.alert.window.sheetParent?.endSheet(paste.alert.window)
        }

        func dispose(paneView: PaneView) {
            invalidateClipboard(paneView: paneView)
            images?.stop()
            detach(owner: paneView)
            stopAutoscroll()
            closePaste()
        }

        var mouseCursor: NSCursor {
            if contentHover { return .pointingHand }
            return switch mouseShape {
            case GHOSTTY_MOUSE_SHAPE_POINTER: .pointingHand
            case GHOSTTY_MOUSE_SHAPE_TEXT: .iBeam
            case GHOSTTY_MOUSE_SHAPE_VERTICAL_TEXT: .iBeamCursorForVerticalLayout
            case GHOSTTY_MOUSE_SHAPE_GRAB: .openHand
            case GHOSTTY_MOUSE_SHAPE_GRABBING, GHOSTTY_MOUSE_SHAPE_MOVE, GHOSTTY_MOUSE_SHAPE_ALL_SCROLL: .closedHand
            case GHOSTTY_MOUSE_SHAPE_N_RESIZE, GHOSTTY_MOUSE_SHAPE_S_RESIZE, GHOSTTY_MOUSE_SHAPE_NS_RESIZE, GHOSTTY_MOUSE_SHAPE_ROW_RESIZE: .resizeUpDown
            case GHOSTTY_MOUSE_SHAPE_W_RESIZE, GHOSTTY_MOUSE_SHAPE_E_RESIZE, GHOSTTY_MOUSE_SHAPE_EW_RESIZE, GHOSTTY_MOUSE_SHAPE_COL_RESIZE: .resizeLeftRight
            case GHOSTTY_MOUSE_SHAPE_NE_RESIZE, GHOSTTY_MOUSE_SHAPE_SW_RESIZE, GHOSTTY_MOUSE_SHAPE_NESW_RESIZE: .frameResize(position: .topRight, directions: .all)
            case GHOSTTY_MOUSE_SHAPE_NW_RESIZE, GHOSTTY_MOUSE_SHAPE_SE_RESIZE, GHOSTTY_MOUSE_SHAPE_NWSE_RESIZE: .frameResize(position: .topLeft, directions: .all)
            case GHOSTTY_MOUSE_SHAPE_CROSSHAIR, GHOSTTY_MOUSE_SHAPE_CELL: .crosshair
            case GHOSTTY_MOUSE_SHAPE_NOT_ALLOWED, GHOSTTY_MOUSE_SHAPE_NO_DROP: .operationNotAllowed
            case GHOSTTY_MOUSE_SHAPE_COPY: .dragCopy
            case GHOSTTY_MOUSE_SHAPE_ALIAS: .dragLink
            case GHOSTTY_MOUSE_SHAPE_CONTEXT_MENU: .contextualMenu
            default: .arrow
            }
        }


        func cursorRects(paneView: PaneView) -> [CGRect] {
            CGRect(x: 0, y: renderInsets.bottom, width: paneView.bounds.width,
                   height: max(0, paneView.bounds.height - renderInsets.top - renderInsets.bottom))
                .subtracting(paneView.subviews.filter { $0 !== backing && !$0.isHidden && $0.alphaValue > 0 }.map(\.frame))
        }

        func setMouseShape(paneView: PaneView, _ shape: ghostty_action_mouse_shape_e) {
            guard mouseShape != shape else { return }
            mouseShape = shape
            paneView.cursorHost?.invalidateCursorRects(for: paneView)
        }

        func refreshScroller(paneView: PaneView) {
            updateScroller(paneView: paneView, position: scrollPosition(), alternate: ghostty_surface_is_alternate_screen(surface))
        }

        func updateScroller(paneView: PaneView, position: ScrollPosition, alternate: Bool) {
            #if KIDO_VISUAL
            paneView.visualScrollerRefreshes += 1
            #endif
            let changed = self.alternate != alternate || scrollGeometry.position.retainedHistoryRows != position.retainedHistoryRows
                || scrollGeometry.position.rows != position.rows || (scrollTarget == nil && scrollGeometry.position.offset != position.offset)
            guard changed else { return }
            self.invalidateScroll()
            updateAlternate(paneView: paneView, alternate)
            scrollGeometry.position = position
            if alternate { clearScrollTarget() }
            queueScroll(paneView: paneView)
        }

        func presentScroll() {
            let (position, applied, _) = scrollPresentation
            let distance = applied ?? Double(position.retainedHistoryRows - position.offset)
            scroller.update(history: position.retainedHistoryRows, rows: position.rows,
                            offset: Double(position.retainedHistoryRows) - distance, alternate: alternate)
        }

        func requestScroll(paneView: PaneView, _ distance: Int) {
            suppressMomentum = true
            wheelRemainder = 0
            requestScrollDistance(paneView: paneView) { _ in Double(distance) }
        }

        func requestScrollDistance(paneView: PaneView, snapshot: ScrollPosition? = nil, _ move: @Sendable (Double) -> Double) {
            let snapshot = snapshot ?? scrollPosition()
            let position = Double(snapshot.retainedHistoryRows - snapshot.offset)
            let limit = Double(snapshot.retainedHistoryRows)
            let previous = scrollDistance ?? position
            let distance = max(0, min(limit, move(previous)))
            guard distance != previous else { return }
            self.invalidateScroll()
            self.target.withLock { $0 = distance }
            scrollRender = true
            queueScroll(paneView: paneView)
        }

        func queueScroll(paneView: PaneView) {
            guard scrollPending == nil else { return }
            let revision = self.scrollRevision
            scrollPending = revision
            self.scrolling.async { [self, weak paneView] in
                let (distance, moved) = self.viewport.withLock { _ in
                    let distance = scrollDistance
                    let moved = if let distance { self.scrollPosition(distance: distance)?.position } else { self.scrollPosition() }
                    return (distance, moved)
                }
                DispatchQueue.main.async {
                    guard let paneView else { return }
                    guard self.scrollPending == revision else { return }
                    self.scrollPending = nil
                    if self.scrollRevision != revision { self.queueScroll(paneView: paneView); return }
                    let render = self.scrollRender
                    self.scrollRender = false
                    if let moved {
                        self.scrollGeometry.position = moved
                        self.scrollPresentation = (moved, distance, revision)
                        self.presentScroll()
                        if render, self.presented.visible, paneView.window?.firstResponder !== paneView {
                            _ = ghostty_surface_request_render_with_token(self.surface, 0)
                        }
                    }
                    if self.scrollDistance != distance { self.queueScroll(paneView: paneView) }
                }
            }
        }

        func prepareScrollSnap() -> Int {
            suppressMomentum = true
            wheelRemainder = 0
            return self.invalidateScroll()
        }

        func snapScroll() {
            let revision = prepareScrollSnap()
            let applied = self.viewport.withLock { adjustment -> (ScrollPosition, Double)? in
                guard let distance = scrollDistance else { return nil }
                let aligned = distance.rounded()
                self.target.withLock { $0 = aligned }
                guard let moved = self.scrollPosition(distance: aligned) else { return nil }
                adjustment += moved.viewportDelta
                return (moved.position, aligned)
            }
            if let (moved, aligned) = applied {
                scrollGeometry.position = moved
                scrollPresentation = (moved, aligned, revision)
            }
            presentScroll()
        }

        func resetScroll() {
            snapScroll()
            let revision = self.invalidateScroll()
            clearScrollTarget()
            let moved = self.viewport.withLock { adjustment -> ScrollPosition? in
                guard let moved = self.scrollPosition(distance: 0) else { return nil }
                adjustment += moved.viewportDelta
                return moved.position
            }
            if let moved {
                scrollGeometry.position = moved
                scrollPresentation = (moved, nil, revision)
            }
            presentScroll()
        }

        func updateAlternate(paneView: PaneView, _ alternate: Bool) {
            guard self.alternate != alternate else { return }
            if case .entering = copyMode {} else { endCopy(paneView: paneView) }
            self.alternate = alternate
            note("pane \(context.pane) alternate screen=\(alternate)")
            paneView.onAlternateChange()
            resetScroll()
            paneView.find?.search()
        }

        func captureScrollerIfNeeded(paneView: PaneView) {
            guard !paneView.disposed, self.scrollTarget == nil, self.outputUpdate.withLock({ state in
                guard state.latest == nil, !state.capturing, state.requested else { return false }
                state.capturing = true
                return true
            }) else { return }
            self.scrolling.async { [self] in self.publishOutputUpdate(completed: 0) }
        }

        func applyOutputUpdate(paneView: PaneView) {
            let (update, completed) = self.outputUpdate.withLock { state in
                defer { state.latest = nil; state.completed = 0 }
                return (state.latest, state.completed)
            }
            self.feed.withLock { $0.parsing -= completed }
            guard let update else { return }
            updateScroller(paneView: paneView, position: update.position, alternate: update.alternate)
            if scrollDistance != scrollPresentation.distance { queueScroll(paneView: paneView) }
            if update.captured != scrollGeometry.captured {
                _ = prepareScrollSnap()
                self.target.withLock { $0 = $0?.rounded() }
                queueScroll(paneView: paneView)
            }
            scrollGeometry.captured = update.captured
            completeEntry(paneView: paneView)
            captureScrollerIfNeeded(paneView: paneView)
        }

        func toggleCopyMode(paneView: PaneView, _ sender: Any?) {
            guard !paneView.webviewFocused else { return }
            guard copyMode == nil else { return endCopy(paneView: paneView) }
            startCopy(paneView: paneView)
        }

        func startCopy(paneView: PaneView) {
            guard !paneView.disposed, acceptingInput, paneView.superview != nil, !paneView.isHiddenOrHasHiddenAncestor, paneView.window?.attachedSheet == nil,
                  paste == nil, clipboard == nil, pressed.isEmpty, !restoring,
                  (paneView.window?.delegate as? WindowOwner)?.uploading(paneView) != true else { return refuseCopy(paneView: paneView) }
            let deadline = DispatchWorkItem { [weak self, weak paneView] in MainActor.assumeIsolated { guard let self, let paneView else { return }; self.refuseCopy(paneView: paneView) } }
            copyMode = .entering(deadline)
            paneView.find?.search(navigate: false)
            paneView.inputContext?.discardMarkedText()
            unmarkText(paneView: paneView)
            lastPerformKeyEvent = nil
            presentCopy(paneView: paneView)
            DispatchQueue.main.asyncAfter(deadline: .now() + PaneView.copyEntryTimeout, execute: deadline)
            feed.withLock { $0.freeze = .entering }
            completeEntry(paneView: paneView)
        }

        func refuseCopy(paneView: PaneView) {
            endCopy(paneView: paneView)
            paneView.beep()
        }

        func completeEntry(paneView: PaneView) {
            #if KIDO_VISUAL
            guard !paneView.visualHoldCopyEntry else { return }
            #endif
            guard case .entering(let deadline) = copyMode, !restoring, feed.withLock({ state in
                guard state.freeze == .entering, state.parsing == 0 else { return false }
                state.freeze = .frozen
                return true
            }) else { return }
            deadline.cancel()
            refreshScroller(paneView: paneView)
            scrollGeometry.captured = ghostty_surface_mouse_captured(surface)
            snapScroll()
            var metrics = ghostty_surface_grid_metrics_s(), bar = ghostty_surface_scrollbar_s()
            guard ghostty_surface_grid_metrics(surface, &metrics), ghostty_surface_scrollbar(surface, &bar) else { return refuseCopy(paneView: paneView) }
            let cursor = metrics.cursor_in_viewport ? (x: Int(metrics.cursor_column), y: Int(bar.offset) + Int(metrics.cursor_row))
                : (x: 0, y: Int(bar.offset + bar.len) - 1)
            copyMode = .cursor
            guard select(cursor, cursor) else { return refuseCopy(paneView: paneView) }
            presentCopy(paneView: paneView)
            paneView.window?.makeFirstResponder(paneView)
            paneView.find?.search(navigate: false)
            replayCopyPress(paneView: paneView)
        }

        func endCopy(paneView: PaneView) {
            guard let mode = copyMode else { return }
            if case .entering(let deadline) = mode { deadline.cancel() } else {
                _ = ghostty_surface_set_selection(surface, nil)
                paneView.find?.close()
            }

            let dirty = feed.withLock { state in
                defer { state.freeze = .off; state.dirty = false }
                return state.dirty
            }
            copyMode = nil
            if case .pending = leftGesture { leftGesture = .swallowed }
            else if case .released = leftGesture { leftGesture = nil }
            copyFind = (nil, true)
            stopAutoscroll()
            presentCopy(paneView: paneView)
            if case .entering = mode { paneView.find?.search(navigate: false) }
            if dirty {
                do {
                    self.restoring = true
                    try? self.view?.resync()
                }
            }
        }

        func presentCopy(paneView: PaneView) {
            paneView.copyLabel.isHidden = copyMode == nil
            let entering = if case .entering = copyMode { true } else { false }
            (paneView.copyLabel.subviews[0] as? NSTextField)?.attributedStringValue = NSAttributedString(string: entering ? "COPY…" : "COPY", attributes: [
                .font: NSFont.systemFont(ofSize: 11, weight: .semibold), .kern: 0.44, .foregroundColor: entering ? Chrome.inkSecondary : Chrome.ink])
            paneView.needsLayout = true
            presentScroll()
        }

        func select(_ anchor: (x: Int, y: Int), _ cursor: (x: Int, y: Int)) -> Bool {
            var selection = ghostty_selection_s(top_left: point(anchor), bottom_right: point(cursor), rectangle: false)
            return ghostty_surface_set_selection(surface, &selection)
        }

        func selectLines(_ anchor: Int, _ cursor: Int) -> Bool {
            var bar = ghostty_surface_scrollbar_s()
            guard ghostty_surface_scrollbar(surface, &bar) else { return false }
            var top = min(anchor, cursor), bottom = max(anchor, cursor)
            while top > 0, ghostty_surface_row_wrapped(surface, UInt32(top - 1)) { top -= 1 }
            while bottom < Int(bar.total) - 1, ghostty_surface_row_wrapped(surface, UInt32(bottom)) { bottom += 1 }
            return select((0, top), (Int(ghostty_surface_size(surface).columns) - 1, bottom))
        }

        func copyKey(paneView: PaneView, _ event: NSEvent) {
            let mods = event.modifierFlags.intersection([.shift, .control, .option, .command])
            let key = event.charactersIgnoringModifiers?.lowercased() ?? ""
            let name = switch (mods, event.keyCode) {
            case ([], 53): "q"
            case ([], 36), ([], 76): "y"
            case ([], 123): "h"
            case ([], 124): "l"
            case ([], 125): "j"
            case ([], 126): "k"
            case ([.command], _) where key == "c": "y"
            case ([.control], _) where key == "u" || key == "d": "^" + key
            case ([], _), ([.shift], _): event.characters ?? ""
            default: ""
            }
            if case .entering = copyMode { if name == "q" { endCopy(paneView: paneView) }; return }
            if name == "q", event.keyCode == 53, let find = paneView.find { return find.close() }
            switch name {
            case "q": endCopy(paneView: paneView)
            case "/", "?":
                copyFind.older = name == "?"
                paneView.showFind()
            case "n", "N":
                guard let find = paneView.find else { return copyFind.query == nil ? () : paneView.openFind(navigate: true) }
                if copyFind.older == (name == "n") { find.next() } else { find.previous() }
            case "y", "v", "V", "h", "l", "w", "b", "e", "^", "j", "k", "0", "$", "^u", "^d", "g", "G": copyMove(paneView: paneView, name)
            case "p":
                guard hasSelection else { paneView.beep(); return }
                paneView.openPrompt()
            default: break
            }
        }

        func copyMove(paneView: PaneView, _ name: String, to point: (x: Int, y: Int)? = nil) {
            if case .entering = copyMode { return }
            guard let bounds = selectionBounds() else { return endCopy(paneView: paneView) }
            var anchor = bounds.0
            var cursor = bounds.1
            var lines = false, selecting = false
            switch copyMode {
            case .lines(let a, let c): (anchor, cursor, lines) = (a, c, true)
            case .selecting: selecting = true
            default: anchor = cursor
            }
            switch name {
            case "y":
                if selecting || lines {
                    copyingLines = lines
                    _ = ghostty_surface_binding_action(surface, "copy_to_clipboard", 17)
                    copyingLines = false
                }
                return endCopy(paneView: paneView)
            case "v" where selecting, "V" where lines:
                copyMode = .cursor
                if !select(cursor, cursor) { endCopy(paneView: paneView) }
                return
            case "v":
                copyMode = .selecting
                if !select(anchor, cursor) { endCopy(paneView: paneView) }
                return
            case "V":
                copyMode = .lines(anchor: anchor, cursor: cursor)
                if !selectLines(anchor.y, cursor.y) { endCopy(paneView: paneView) }
                return
            default: break
            }
            var bar = ghostty_surface_scrollbar_s()
            guard ghostty_surface_scrollbar(surface, &bar) else { return endCopy(paneView: paneView) }
            let columns = Int(ghostty_surface_size(surface).columns), rows = Int(bar.len), history = Int(bar.total) - rows, row = cursor.y
            switch name {
            case "h", "l", "w", "b", "e", "^":
                let motion = switch name {
                case "h": GHOSTTY_POINT_MOTION_LEFT
                case "l": GHOSTTY_POINT_MOTION_RIGHT
                case "w": GHOSTTY_POINT_MOTION_WORD_NEXT
                case "b": GHOSTTY_POINT_MOTION_WORD_PREVIOUS
                case "e": GHOSTTY_POINT_MOTION_WORD_END
                default: GHOSTTY_POINT_MOTION_FIRST_NONBLANK
                }
                guard let moved = movePoint(motion, cursor) else { return endCopy(paneView: paneView) }
                cursor = moved
            case "j": cursor.y += 1
            case "k": cursor.y -= 1
            case "0": cursor.x = 0
            case "$": cursor.x = columns - 1
            case "^u": cursor.y -= max(1, rows / 2)
            case "^d": cursor.y += max(1, rows / 2)
            case "g": cursor.y = 0
            case "G": cursor.y = history + rows - 1
            default: if let point { cursor = point }
            }
            cursor = (min(max(0, cursor.x), columns - 1), min(max(0, cursor.y), history + rows - 1))
            if lines { copyMode = .lines(anchor: anchor, cursor: cursor) }
            guard lines ? cursor.y == row || selectLines(anchor.y, cursor.y) : select(selecting ? anchor : cursor, cursor) else { return endCopy(paneView: paneView) }
            let top = history - (scrollTarget ?? (history - Int(bar.offset)))
            if !alternate, cursor.y < top || cursor.y >= top + rows {
                requestScroll(paneView: paneView, history - (cursor.y < top ? max(0, cursor.y - 2) : min(history, cursor.y + 3 - rows)))
            }
        }

        func complete(_ state: UnsafeMutableRawPointer, _ text: String) {
            complete(state, [KoClipboardContent(mime: "text/plain", data: Data(text.utf8))])
        }

        func complete(_ state: UnsafeMutableRawPointer, _ contents: [KoClipboardContent], available: [String] = []) {
            snapScroll()
            GhosttyRuntime.completeClipboard(surface, contents, available: available, state, confirmed: true)
        }

        func listClipboard(paneView: PaneView, _ state: UnsafeMutableRawPointer) {
            pasteEvent = (paneView.runtime.pasteboard.changeCount, .now() + PaneView.pasteEventTimeout, pasting)
            complete(state, [], available: pasting == nil ? PasteboardMIME.available(paneView.runtime.pasteboard) : ["text/plain"])
        }

        func receiveClipboardRead(paneView: PaneView, _ read: KoClipboardRead) {
            guard acceptingInput, clipboard == nil, paneView.runtime.clipboard.read != .deny else { return refuse(paneView: paneView, read) }
            let board = paneView.runtime.pasteboard
            if read.mimes.isEmpty {
                paneView.client?.answerClipboard(id: read.id, contents: [], available: PasteboardMIME.available(board))
                return
            }
            if let event = pasteEvent {
                pasteEvent = nil
                if DispatchTime.now() < event.deadline {
                    guard event.changeCount == board.changeCount else {
                        paneView.client?.answerClipboard(id: read.id, contents: [])
                        return
                    }
                    return serve(paneView: paneView, read, text: event.text)
                }
            }
            if paneView.runtime.clipboard.read == .allow { return serve(paneView: paneView, read) }
            clipboard = (read, nil, .now() + PaneView.clipboardTimeout)
            guard let owner = paneView.window?.delegate as? WindowOwner else { return finishClipboard(paneView: paneView, false) }
            owner.requestClipboard(paneView, read.mimes.allSatisfy { $0 == "text/plain" } ? .clipboard : .rich)
        }

        func refuse(paneView: PaneView, _ read: KoClipboardRead) {
            paneView.client?.answerClipboard(id: read.id, contents: nil)
        }

        func serve(paneView: PaneView, _ read: KoClipboardRead, text: String? = nil) {
            let board = paneView.runtime.pasteboard
            let available = read.list ? PasteboardMIME.available(board) : []
            let contents = text.map { read.mimes.contains("text/plain") ? [KoClipboardContent(mime: "text/plain", data: Data($0.utf8))] : [] } ?? PasteboardMIME.read(board, read.mimes)
            guard text == nil, clipboard == nil, read.mimes.contains("image/png"), !contents.contains(where: { $0.mime == "image/png" }),
                  let tiff = board.data(forType: .tiff) else {
                paneView.client?.answerClipboard(id: read.id, contents: contents, available: available)
                return
            }
            clipboard = (read, nil, .distantFuture)
            Task { [weak self, weak paneView] in
                let converted = try? await Upload(image: tiff)
                guard let self, let paneView, clipboard?.read.id == read.id else { return }
                clipboard = nil
                if copyMode != nil { return refuse(paneView: paneView, read) }
                let png: [KoClipboardContent] = if case .data(let data)? = converted?.sources.first?.bytes { [KoClipboardContent(mime: "image/png", data: data)] } else { [] }
                paneView.client?.answerClipboard(id: read.id, contents: contents + png, available: available)
            }
        }

        func expireClipboard(paneView: PaneView) {
            guard let clipboard else { return }
            let timeout = DispatchWorkItem { [weak self, weak paneView] in guard let self, let paneView else { return }; self.finishClipboard(paneView: paneView, false) }
            self.clipboard?.timeout = timeout
            DispatchQueue.main.asyncAfter(deadline: clipboard.deadline, execute: timeout)
        }

        func takeClipboard(paneView: PaneView) -> KoClipboardRead? {
            guard let pending = clipboard else { return nil }
            clipboard = nil
            pending.timeout?.cancel()
            (paneView.window?.delegate as? WindowOwner)?.releaseClipboard(paneView)
            return pending.read
        }

        func finishClipboard(paneView: PaneView, _ granted: Bool) {
            guard let read = takeClipboard(paneView: paneView) else { return }
            if granted { serve(paneView: paneView, read) } else { refuse(paneView: paneView, read) }
        }

        func invalidateClipboard(paneView: PaneView) {
            endCopy(paneView: paneView)
            acceptingInput = false
            pasteEvent = nil
            finishClipboard(paneView: paneView, false)
        }

        func paste(paneView: PaneView, _ text: String) {
            guard paneView.webviewView == nil else { return }
            pasting = text
            defer { pasting = nil }
            _ = ghostty_surface_binding_action(surface, "paste_from_clipboard", 20)
        }

        func pasteImage(paneView: PaneView) -> Bool {
            guard paneView.webviewView == nil else { return false }
            guard pasting == nil, let types = paneView.runtime.pasteboard.types, !types.contains(.fileURL), !types.contains(.string),
                  let type = [NSPasteboard.PasteboardType.png, .tiff].first(where: types.contains) else { return false }
            (paneView.window?.delegate as? WindowOwner)?.uploadImage(paneView.runtime.pasteboard.data(forType: type), to: paneView)
            return true
        }

        func draggingEntered(paneView: PaneView, _ sender: NSDraggingInfo) -> NSDragOperation {
            guard acceptingInput, copyMode == nil, paneView.webviewView == nil else { return [] }
            return .copy
        }

        func performDragOperation(paneView: PaneView, _ sender: NSDraggingInfo) -> Bool {
            guard acceptingInput, copyMode == nil, paneView.webviewView == nil, let owner = paneView.window?.delegate as? WindowOwner else { return false }
            let urls = sender.draggingPasteboard.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
            if urls.isEmpty, let promises = sender.draggingPasteboard.readObjects(forClasses: [NSFilePromiseReceiver.self]) as? [NSFilePromiseReceiver], !promises.isEmpty {
                owner.uploadPromises(promises, to: paneView)
            } else {
                owner.upload(Result { () throws(Failure) in try Upload(files: urls, copying: context.host != .local || owner.sshTarget(paneView) != nil) }, to: paneView)
            }
            return true
        }

        func confirmPaste(paneView: PaneView, _ text: String, _ state: UnsafeMutableRawPointer) {
            guard !paneView.disposed, paste == nil, copyMode == nil, let window = paneView.window else { return complete(state, "") }
            let alert = NSAlert()
            alert.messageText = "Paste this text?"
            alert.informativeText = "It may run commands when pasted into the self."
            alert.addButton(withTitle: "Paste")
            alert.addButton(withTitle: "Cancel")
            let scroll = NSTextView.scrollableTextView()
            scroll.frame = NSRect(x: 0, y: 0, width: 420, height: 160)
            scroll.hasHorizontalScroller = true
            let view = scroll.documentView as! NSTextView
            view.string = text
            view.isEditable = false
            view.font = .monospacedSystemFont(ofSize: NSFont.smallSystemFontSize, weight: .regular)
            alert.accessoryView = scroll
            paste = (alert, state)
            alert.beginSheetModal(for: window) { [weak self, weak paneView] response in
                guard let self, paneView != nil, let paste, paste.alert === alert else { return }
                self.paste = nil
                complete(paste.state, response == .alertFirstButtonReturn ? text : "")
            }
        }

        func inRenderBand(paneView: PaneView, _ point: NSPoint) -> Bool {
            let y = point.y
            return (renderInsets.bottom > 0 && y < renderInsets.bottom)
                || (renderInsets.top > 0 && paneView.bounds.height - y < renderInsets.top)
        }

        func button(paneView: PaneView, _ event: NSEvent, _ state: ghostty_input_mouse_state_e) -> Bool {
            if copyMode != nil {
                if state == GHOSTTY_MOUSE_PRESS { endCopy(paneView: paneView) }
                return true
            }
            if state == GHOSTTY_MOUSE_PRESS {
                    let strip = inRenderBand(paneView: paneView, paneView.convert(event.locationInWindow, from: nil))
                if event.buttonNumber == 0 || strip {
                    paneView.window?.makeFirstResponder(paneView)
                    paneView.onSelect()
                }
                if strip { position(paneView: paneView, event); return true }
                snapScroll()
            } else if !pressed.contains(event.buttonNumber) { return true }
            if state == GHOSTTY_MOUSE_PRESS { position(paneView: paneView, event); pressed.insert(event.buttonNumber) }
            else { pressed.remove(event.buttonNumber) }
            let button = switch event.buttonNumber {
            case 0: GHOSTTY_MOUSE_LEFT
            case 1: GHOSTTY_MOUSE_RIGHT
            case 2: GHOSTTY_MOUSE_MIDDLE
            default: GHOSTTY_MOUSE_UNKNOWN
            }
            return ghostty_surface_mouse_button(surface, state, button, PaneView.mods(event.modifierFlags))
        }

        func position(paneView: PaneView, _ event: NSEvent) {
            updateContentHover(paneView: paneView, event.modifierFlags, point: paneView.convert(event.locationInWindow, from: nil))
            guard copyMode == nil else { return }
            if inRenderBand(paneView: paneView, paneView.convert(event.locationInWindow, from: nil)) && pressed.isEmpty {
                ghostty_surface_mouse_pos(surface, -1, -1, PaneView.mods(event.modifierFlags))
                return
            }
            guard scrollDistance.map({ $0 == $0.rounded() }) != false else { return }
            let pos = paneView.convert(event.locationInWindow, from: nil)
            let point = surfacePoint(paneView: paneView, pos)
            ghostty_surface_mouse_pos(surface, point.x, point.y, PaneView.mods(event.modifierFlags))
        }

        func point(_ cell: (x: Int, y: Int)) -> ghostty_point_s {
            ghostty_point_s(tag: GHOSTTY_POINT_SCREEN, coord: GHOSTTY_POINT_COORD_EXACT, x: UInt32(cell.x), y: UInt32(cell.y))
        }

        func gridCell(paneView: PaneView, _ point: NSPoint) -> (x: Int, y: Int) {
            var bar = ghostty_surface_scrollbar_s()
            _ = ghostty_surface_scrollbar(surface, &bar)
            let size = ghostty_surface_size(surface)
            let columns = max(1, Int(size.columns)), rows = max(1, Int(bar.len))
            let x = min(max(0, Int(floor(point.x / max(1, paneView.cell.width)))), columns - 1)
            let viewportRow = min(max(0, Int(floor((paneView.bounds.height - point.y - renderInsets.top) / max(1, paneView.cell.height)))), rows - 1)
            let y = min(max(0, Int(bar.offset) + viewportRow), max(0, Int(bar.total) - 1))
            return (x, y)
        }

        func gridCell(paneView: PaneView, _ event: NSEvent) -> (x: Int, y: Int) {
            gridCell(paneView: paneView, paneView.convert(event.locationInWindow, from: nil))
        }

        func movePoint(_ motion: ghostty_point_motion_e, _ from: (x: Int, y: Int)) -> (x: Int, y: Int)? {
            var moved = ghostty_point_s()
            guard ghostty_surface_move_point(surface, point(from), motion, &moved) else { return nil }
            return (Int(moved.x), Int(moved.y))
        }

        func decodedText(_ text: inout ghostty_text_s) -> String? {
            guard let bytes = text.text else { return nil }
            defer { ghostty_surface_free_text(surface, &text) }
            return String(decoding: UnsafeRawBufferPointer(start: bytes, count: Int(text.text_len)), as: UTF8.self)
        }

        func cellText(_ cell: (x: Int, y: Int)) -> String? {
            var text = ghostty_text_s()
            let selection = ghostty_selection_s(top_left: point(cell), bottom_right: point(cell), rectangle: false)
            guard ghostty_surface_read_text(surface, selection, &text), let value = decodedText(&text) else { return nil }
            return value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : value
        }

        func wordRange(at cell: (x: Int, y: Int)) -> (start: (x: Int, y: Int), end: (x: Int, y: Int))? {
            guard cellText(cell) != nil else { return nil }
            var start = cell
            if let previous = movePoint(GHOSTTY_POINT_MOTION_WORD_PREVIOUS, cell),
               let previousEnd = movePoint(GHOSTTY_POINT_MOTION_WORD_END, previous),
               previousEnd.y > cell.y || (previousEnd.y == cell.y && previousEnd.x >= cell.x),
               let right = movePoint(GHOSTTY_POINT_MOTION_RIGHT, previous), cellText(right) != nil {
                start = previous
            }
            guard var end = movePoint(GHOSTTY_POINT_MOTION_WORD_END, start) else { return nil }
            if start == cell, let right = movePoint(GHOSTTY_POINT_MOTION_RIGHT, cell), cellText(right) == nil { end = cell }
            return (start, end)
        }

        func selectWord(paneView: PaneView, _ word: (start: (x: Int, y: Int), end: (x: Int, y: Int))) {
            copyMode = .selecting
            if !select(word.start, word.end) { endCopy(paneView: paneView) }
        }

        func readSelection() -> String {
            var text = ghostty_text_s()
            guard ghostty_surface_read_selection(surface, &text) else { return "" }
            return decodedText(&text) ?? ""
        }

        func selectionBounds() -> ((x: Int, y: Int), (x: Int, y: Int))? {
            var value = ghostty_selection_s()
            guard ghostty_surface_selection(surface, &value) else { return nil }
            return ((Int(value.top_left.x), Int(value.top_left.y)), (Int(value.bottom_right.x), Int(value.bottom_right.y)))
        }

        func selectionContains(_ cell: (x: Int, y: Int)) -> Bool {
            guard let (top, bottom) = selectionBounds() else { return false }
            return (cell.y > top.y || (cell.y == top.y && cell.x >= top.x))
                && (cell.y < bottom.y || (cell.y == bottom.y && cell.x <= bottom.x))
        }

        func edgeOverflow(paneView: PaneView, _ point: NSPoint) -> (above: CGFloat, below: CGFloat) {
            (point.y - (paneView.bounds.height - renderInsets.top), renderInsets.bottom - point.y)
        }

        func applyDrag(paneView: PaneView, _ cell: (x: Int, y: Int)) {
            guard let drag = mouseDrag else { return }
            switch drag {
            case .cell(let anchor, _):
                if case .selecting = copyMode {} else {
                    copyMode = .selecting
                    if !select(anchor, cell) { return endCopy(paneView: paneView) }
                }
                copyMove(paneView: paneView, "", to: cell)
            case .word(let start, let end, let anchor, _):
                guard let word = wordRange(at: cell) else { return }
                let (top, bottom) = cell.y < anchor.y || (cell.y == anchor.y && cell.x < anchor.x) ? (word.start, end) : (start, word.end)
                copyMode = .selecting
                if !select(top, bottom) { endCopy(paneView: paneView) }
            case .line(let row, _):
                let columns = Int(ghostty_surface_size(surface).columns)
                copyMode = .lines(anchor: (0, row), cursor: (columns - 1, cell.y))
                if !selectLines(row, cell.y) { endCopy(paneView: paneView) }
            }
        }

        func stopAutoscroll() {
            autoscroll?.invalidate()
            autoscroll = nil
        }

        func updateAutoscroll(paneView: PaneView) {
            guard let point = dragPoint else { return stopAutoscroll() }
            let overflow = edgeOverflow(paneView: paneView, point)
            guard overflow.above > 0 || overflow.below > 0 else { return stopAutoscroll() }
            guard autoscroll == nil else { return }
            let timer = Timer(timeInterval: 0.05, repeats: true) { [weak self, weak paneView] _ in
                MainActor.assumeIsolated { guard let self, let paneView else { return }; self.autoscrollTick(paneView: paneView) }
            }
            RunLoop.main.add(timer, forMode: .common)
            autoscroll = timer
        }

        func autoscrollTick(paneView: PaneView) {
            guard let point = dragPoint, copyMode != nil else { return stopAutoscroll() }
            let overflow = edgeOverflow(paneView: paneView, point)
            guard overflow.above > 0 || overflow.below > 0 else { return stopAutoscroll() }
            let position = scrollPosition()
            let distance = position.retainedHistoryRows - position.offset
            let step = max(1, Int((max(overflow.above, overflow.below) / 40).rounded(.down)) + 1)
            let next = overflow.above > 0 ? min(position.retainedHistoryRows, distance + step) : max(0, distance - step)
            guard next != distance else { return stopAutoscroll() }
            requestScroll(paneView: paneView, next)
            let cell = gridCell(paneView: paneView, point)
            let row = position.retainedHistoryRows - next + (overflow.above > 0 ? 0 : position.rows - 1)
            applyDrag(paneView: paneView, (cell.x, max(0, row)))
        }

        func updateContentHover(paneView: PaneView, _ flags: NSEvent.ModifierFlags, point: NSPoint) {
            let hover = PaneView.contentModifiers(flags) && contentHit(paneView: paneView, point).kind != GHOSTTY_HIT_NONE
            setContentHover(paneView: paneView, hover)
        }

        func setContentHover(paneView: PaneView, _ hover: Bool) {
            guard hover != contentHover else { return }
            contentHover = hover
            paneView.cursorHost?.invalidateCursorRects(for: paneView)
            mouseCursor.set()
        }

        func mouseDown(paneView: PaneView, with event: NSEvent) {
            if PaneView.contentModifiers(event.modifierFlags), !paneView.disposed {
                let point = paneView.convert(event.locationInWindow, from: nil)
                let hit = contentHit(paneView: paneView, point)
                if hit.kind != GHOSTTY_HIT_NONE {
                    leftGesture = .content(point, hit)
                    paneView.window?.makeFirstResponder(paneView)
                    paneView.onSelect()
                    return
                }
            }
            if copyMode == nil, PaneView.copyPress(event) {
                beginCopyPress(paneView: paneView, event)
                return
            }
            if copyMode == nil {
                if leftGesture != nil { return }
                return _ = button(paneView: paneView, event, GHOSTTY_MOUSE_PRESS)
            }
            guard !paneView.disposed else { return }
            if entering {
                if PaneView.copyPress(event) {
                    let point = paneView.convert(event.locationInWindow, from: nil)
                    let cell = gridCell(paneView: paneView, point)
                    if case .pending(var press) = leftGesture {
                        press.cell = cell
                        press.clickCount = max(press.clickCount, event.clickCount)
                        press.move(to: point, cell: cell)
                        leftGesture = .pending(press)
                    } else {
                        leftGesture = .pending(CopyPress(cell: cell, clickCount: event.clickCount, latest: cell,
                                                         point: point, selection: nil))
                    }
                }
                return
            }
            let point = paneView.convert(event.locationInWindow, from: nil)
            copyMouseDown(paneView: paneView, cell: gridCell(paneView: paneView, point), clickCount: event.clickCount,
                          shift: event.modifierFlags.contains(.shift), point: point)
        }

        func beginCopyPress(paneView: PaneView, _ event: NSEvent) {
            let point = paneView.convert(event.locationInWindow, from: nil)
            let cell = gridCell(paneView: paneView, point)
            let press = CopyPress(cell: cell, clickCount: event.clickCount, latest: cell,
                                  point: point, selection: selectionBounds())
            paneView.window?.makeFirstResponder(paneView)
            paneView.onSelect()
            startCopy(paneView: paneView)
            if copyMode == nil {
                leftGesture = .swallowed
            } else {
                leftGesture = .pending(press)
                if !entering { replayCopyPress(paneView: paneView) }
            }
        }

        func replayCopyPress(paneView: PaneView) {
            let press: CopyPress
            let released: Bool
            switch leftGesture {
            case .pending(let value):
                press = value
                released = false
            case .released(let value):
                press = value
                released = true
            default: return
            }
            leftGesture = nil
            if let selection = press.selection {
                copyMode = .selecting
                guard select(selection.0, selection.1) else { return endCopy(paneView: paneView) }
            }
            copyMouseDown(paneView: paneView, cell: press.cell, clickCount: press.clickCount, shift: press.selection != nil, point: press.point)
            if press.latest != press.cell { advanceDrag(paneView: paneView, to: press.latest, point: press.point) }
            if released { endMouseDrag() } else { updateAutoscroll(paneView: paneView) }
        }

        func copyMouseDown(paneView: PaneView, cell: (x: Int, y: Int), clickCount: Int, shift: Bool, point: NSPoint) {
            paneView.window?.makeFirstResponder(paneView)
            snapScroll()
            stopAutoscroll()
            dragPoint = point
            if shift, let selection = selectionBounds() {
                switch copyMode {
                case .lines(let anchor, _):
                    mouseDrag = .line(row: anchor.y, last: cell)
                case .selecting:
                    mouseDrag = .cell(anchor: selection.0, last: cell)
                default:
                    copyMode = .selecting
                    mouseDrag = .cell(anchor: cell, last: cell)
                }
                copyMove(paneView: paneView, "", to: cell)
                return
            }
            if clickCount >= 3 {
                let columns = Int(ghostty_surface_size(surface).columns)
                copyMode = .lines(anchor: (0, cell.y), cursor: (columns - 1, cell.y))
                mouseDrag = .line(row: cell.y, last: cell)
                if !selectLines(cell.y, cell.y) { endCopy(paneView: paneView) }
            } else if clickCount == 2, let word = wordRange(at: cell) {
                mouseDrag = .word(start: word.start, end: word.end, anchor: cell, last: cell)
                selectWord(paneView: paneView, word)
            } else {
                copyMode = .cursor
                mouseDrag = .cell(anchor: cell, last: cell)
                if !select(cell, cell) { endCopy(paneView: paneView) }
            }
        }

        func advanceDrag(paneView: PaneView, to cell: (x: Int, y: Int), point: NSPoint) {
            mouseDrag = mouseDrag?.moved(to: cell)
            dragPoint = point
            updateAutoscroll(paneView: paneView)
            applyDrag(paneView: paneView, cell)
        }

        func endMouseDrag() {
            stopAutoscroll()
            mouseDrag = nil
            dragPoint = nil
        }

        func mouseUp(paneView: PaneView, with event: NSEvent) {
            if case .content(let point, let hit) = leftGesture {
                leftGesture = nil
                guard !paneView.disposed else { return }
                let release = paneView.convert(event.locationInWindow, from: nil)
                guard hypot(release.x - point.x, release.y - point.y) < 3 else { return }
                activateContent(paneView: paneView, hit, at: point)
                return
            }
            guard copyMode != nil else {
                if leftGesture != nil, event.buttonNumber == 0 {
                    leftGesture = nil
                    return
                }
                _ = button(paneView: paneView, event, GHOSTTY_MOUSE_RELEASE)
                ghostty_surface_mouse_pressure(surface, 0, 0)
                return
            }
            if entering {
                switch leftGesture {
                case .pending(var press):
                    let point = paneView.convert(event.locationInWindow, from: nil)
                    press.move(to: point, cell: gridCell(paneView: paneView, point))
                    leftGesture = .released(press)
                case .swallowed, .none:
                    leftGesture = nil
                case .released, .content:
                    break
                }
                return
            }
            if event.buttonNumber == 0 { leftGesture = nil }
            endMouseDrag()
        }

        func rightMouseDown(paneView: PaneView, with event: NSEvent, fallback: () -> Void) {
            guard copyMode != nil else {
                let captured = ghostty_surface_mouse_captured(surface)
                let consumed = button(paneView: paneView, event, GHOSTTY_MOUSE_PRESS)
                if !captured {
                    let removed = pressed.remove(event.buttonNumber) ?? pressed.remove(1)
                    if removed != nil {
                        _ = ghostty_surface_mouse_button(surface, GHOSTTY_MOUSE_RELEASE, GHOSTTY_MOUSE_RIGHT, PaneView.mods(event.modifierFlags))
                    }
                    if let menu = menu(paneView: paneView, for: event) { NSMenu.popUpContextMenu(menu, with: event, for: paneView) }
                } else if !consumed {
                    fallback()
                }
                return
            }
            if case .entering = copyMode { return }
            paneView.window?.makeFirstResponder(paneView)
            selectForMenu(paneView: paneView, event)
            if let menu = menu(paneView: paneView, for: event) { NSMenu.popUpContextMenu(menu, with: event, for: paneView) }
        }

        func selectForMenu(paneView: PaneView, _ event: NSEvent) {
            guard copyMode != nil else { return }
            let cell = gridCell(paneView: paneView, event)
            if case .cursor = copyMode {
                if let word = wordRange(at: cell) { selectWord(paneView: paneView, word) }
            } else if !selectionContains(cell), let word = wordRange(at: cell) {
                selectWord(paneView: paneView, word)
            }
        }

        func rightMouseUp(paneView: PaneView, with event: NSEvent) {
            if copyMode == nil { _ = button(paneView: paneView, event, GHOSTTY_MOUSE_RELEASE) }
        }

        func otherMouseDown(paneView: PaneView, with event: NSEvent) { if copyMode == nil { _ = button(paneView: paneView, event, GHOSTTY_MOUSE_PRESS) } }

        func otherMouseUp(paneView: PaneView, with event: NSEvent) { if copyMode == nil { _ = button(paneView: paneView, event, GHOSTTY_MOUSE_RELEASE) } }

        func mouseEntered(paneView: PaneView, with event: NSEvent) { position(paneView: paneView, event) }

        func mouseMoved(paneView: PaneView, with event: NSEvent) { position(paneView: paneView, event) }

        func mouseDragged(paneView: PaneView, with event: NSEvent) {
            if case .content = leftGesture {
                leftGesture = .swallowed
                return
            }
            if entering {
                if case .pending(var press) = leftGesture {
                    let point = paneView.convert(event.locationInWindow, from: nil)
                    press.move(to: point, cell: gridCell(paneView: paneView, point))
                    leftGesture = .pending(press)
                }
                return
            }
            if copyMode == nil {
                if leftGesture != nil {
                    #if KIDO_VISUAL
                    paneView.visualSwallowedDrags += 1
                    #endif
                    return
                }
                return position(paneView: paneView, event)
            }
            guard let drag = mouseDrag else { return }
            let point = paneView.convert(event.locationInWindow, from: nil)
            let cell = gridCell(paneView: paneView, point)
            guard cell != drag.last else { return }
            advanceDrag(paneView: paneView, to: cell, point: point)
        }

        func rightMouseDragged(paneView: PaneView, with event: NSEvent) { position(paneView: paneView, event) }

        func otherMouseDragged(paneView: PaneView, with event: NSEvent) { position(paneView: paneView, event) }

        func mouseExited(paneView: PaneView, with event: NSEvent) {
            setContentHover(paneView: paneView, false)
            guard NSEvent.pressedMouseButtons == 0, copyMode == nil else { return }
            ghostty_surface_mouse_pos(surface, -1, -1, PaneView.mods(event.modifierFlags))
        }

        func menu(paneView: PaneView, for event: NSEvent) -> NSMenu? {
            guard hasSelection else { return nil }
            let menu = NSMenu()
            let copy = NSMenuItem(title: "Copy", action: #selector(PaneView.copySelectionItem(_:)), keyEquivalent: "c")
            copy.keyEquivalentModifierMask = .command
            copy.target = paneView
            menu.addItem(copy)
            let prompt = NSMenuItem(title: "Prompt with Selection…", action: #selector(PaneView.promptSelectionItem(_:)), keyEquivalent: "o")
            prompt.keyEquivalentModifierMask = .command
            prompt.target = paneView
            menu.addItem(prompt)
            return menu
        }

        func bindingAction(paneView: PaneView, _ action: String) {
            #if KIDO_VISUAL
            paneView.visualBindingActions += 1
            #endif
            _ = ghostty_surface_binding_action(surface, action, UInt(action.utf8.count))
        }

        func selectAll(paneView: PaneView, _ sender: Any?) { bindingAction(paneView: paneView, "select_all") }

        func paste(paneView: PaneView, _ sender: Any?) { if paneView.webviewView == nil { bindingAction(paneView: paneView, "paste_from_clipboard") } }

        func copySelectionItem(paneView: PaneView, _ sender: Any?) {
            if copyMode != nil { copyMove(paneView: paneView, "y") }
            else { bindingAction(paneView: paneView, "copy_to_clipboard") }
        }

        func promptDelivered(paneView: PaneView) {
            if copyMode != nil { endCopy(paneView: paneView) } else { _ = ghostty_surface_set_selection(surface, nil) }
        }

        func pressureChange(with event: NSEvent) {
            guard !pressed.isEmpty else { return }
            ghostty_surface_mouse_pressure(surface, UInt32(event.stage), Double(event.pressure))
        }

        func scrollWheel(paneView: PaneView, with event: NSEvent) {
            let time = CACurrentMediaTime()
            debug("wheel pane=\(context.pane) time=\(time) phase=\(event.phase.rawValue) momentum=\(event.momentumPhase.rawValue) precise=\(event.hasPreciseScrollingDeltas) delta=\(event.scrollingDeltaY) eventTime=\(event.timestamp)")
            let strip = inRenderBand(paneView: paneView, paneView.convert(event.locationInWindow, from: nil))
            if strip { position(paneView: paneView, event) }
            let precise = event.hasPreciseScrollingDeltas
            if event.momentumPhase.isEmpty && event.scrollingDeltaY != 0 { suppressMomentum = false }
            if suppressMomentum && !event.momentumPhase.isEmpty { return }
            for _ in 0..<3 {
                let intent = copyMode == nil ? ghostty_surface_wheel_intent(surface, strip) : alternate ? GHOSTTY_WHEEL_IGNORE : GHOSTTY_WHEEL_VIEWPORT
                let accepted = copyMode != nil || intent == GHOSTTY_WHEEL_PROGRAM || ghostty_surface_wheel_input(surface, 0, 0, 0, PaneView.mods(event.modifierFlags), strip, intent)
                if !accepted { continue }
                if wheelOwner != intent { wheelRemainder = 0; wheelOwner = intent }
                debug("wheel-route pane=\(context.pane) disposition=\(intent.rawValue)")
                if intent == GHOSTTY_WHEEL_IGNORE { return }
                if intent == GHOSTTY_WHEEL_VIEWPORT {
                    guard event.scrollingDeltaY != 0 else { return }
                    let delta = event.scrollingDeltaY
                    let wheelMultiplier = paneView.runtime.values.mouse.scrollMultiplier
                    let current = scrollPosition()
                    if current.retainedHistoryRows == 0 {
                        wheelRemainder = 0
                        requestScrollDistance(paneView: paneView, snapshot: current) { _ in 0 }
                        return
                    }
                    let distance = scrollDistance ?? Double(current.retainedHistoryRows - current.offset)
                    if precise && pressed.isEmpty {
                        let rows = delta * wheelMultiplier.precision / Double(max(1, rowHeight))
                        requestScrollDistance(paneView: paneView, snapshot: current) { $0 + rows }
                        return
                    }
                    if distance != distance.rounded() { snapScroll() }
                    wheelRemainder += precise ? delta * wheelMultiplier.precision / Double(max(1, rowHeight))
                        : (delta > 0 ? max(1, delta) : min(-1, delta)) * wheelMultiplier.discrete
                    let rows = Int(wheelRemainder)
                    wheelRemainder -= Double(rows)
                    if rows != 0 {
                        requestScrollDistance(paneView: paneView, snapshot: current) { $0.rounded() + Double(rows) }
                    }
                    return
                }
                scroller.reveal()
                if scrollDistance.map({ $0 != $0.rounded() }) == true { snapScroll() }
                let momentum: ghostty_input_mouse_momentum_e = switch event.momentumPhase {
                case .began: GHOSTTY_MOUSE_MOMENTUM_BEGAN
                case .stationary: GHOSTTY_MOUSE_MOMENTUM_STATIONARY
                case .changed: GHOSTTY_MOUSE_MOMENTUM_CHANGED
                case .ended: GHOSTTY_MOUSE_MOMENTUM_ENDED
                case .cancelled: GHOSTTY_MOUSE_MOMENTUM_CANCELLED
                case .mayBegin: GHOSTTY_MOUSE_MOMENTUM_MAY_BEGIN
                default: GHOSTTY_MOUSE_MOMENTUM_NONE
                }
                let mods = (precise ? 1 : 0) | Int32(momentum.rawValue) << 1
                if ghostty_surface_wheel_input(surface, event.scrollingDeltaX, event.scrollingDeltaY, mods,
                                               PaneView.mods(event.modifierFlags), strip, intent) { return }
            }
        }

        func keyAction(
            _ action: ghostty_input_action_e,
            event: NSEvent,
            translationMods: NSEvent.ModifierFlags? = nil,
            text: String? = nil,
            composing: Bool = false
        ) -> Bool {
            var key = ghostty_input_key_s()
            key.action = action
            key.keycode = UInt32(event.keyCode)
            key.mods = PaneView.mods(event.modifierFlags)
            key.consumed_mods = PaneView.mods((translationMods ?? event.modifierFlags).subtracting([.control, .command]))
            key.composing = composing
            if event.type == .keyDown || event.type == .keyUp,
               let scalar = PaneView.characters(event, modifiers: [])?.unicodeScalars.first {
                key.unshifted_codepoint = scalar.value
            }
            guard let text, let first = text.utf8.first, first >= 0x20, first != 0x7F else {
                return ghostty_surface_key(surface, key)
            }
            return text.withCString { ptr in
                key.text = ptr
                return ghostty_surface_key(surface, key)
            }
        }

        func committedText(_ action: ghostty_input_action_e, _ text: String) {
            var key = ghostty_input_key_s()
            key.action = action
            text.withCString { ptr in
                key.text = ptr
                _ = ghostty_surface_key(surface, key)
            }
        }

        func keyDown(paneView: PaneView, with event: NSEvent) {
            if paneView.webviewView != nil {
                guard paneView.acceptsKeyInput, PaneView.isWebviewInterrupt(event) else { return }
                webviewInterruptKey = event.keyCode
            }
            debug("key route code=\(event.keyCode) pane=\(context.pane) firstResponder=\(PaneView.owner(paneView.window?.firstResponder)?.pane.description ?? (paneView.window?.firstResponder).map { String(describing: type(of: $0)) } ?? "none")")
            #if KIDO_VISUAL
            paneView.visualKeyEvents += 1
            #endif
            if copyMode != nil { return copyKey(paneView: paneView, event) }
            if scrollTarget != nil { resetScroll() }
            if let find = paneView.find, event.keyCode == 53 { find.close(); return }
            if event.keyCode == 53, (paneView.window?.delegate as? WindowOwner)?.cancelUploads(paneView) == true { return }
            if let find = paneView.find, event.keyCode == 36, event.modifierFlags.isDisjoint(with: [.command, .control, .option]) {
                if event.modifierFlags.contains(.shift) { find.previous() } else { find.next() }
                return
            }
            let translated = ghostty_surface_key_translation_mods(surface, PaneView.mods(event.modifierFlags)).eventFlags
            var translationMods = event.modifierFlags
            for flag in [NSEvent.ModifierFlags.shift, .control, .option, .command] {
                if translated.contains(flag) { translationMods.insert(flag) } else { translationMods.remove(flag) }
            }
            // AppKit IMEs (Korean in particular) need the original event object
            // whenever the modifiers are unchanged.
            let translationEvent = translationMods == event.modifierFlags ? event : NSEvent.keyEvent(
                with: event.type,
                location: event.locationInWindow,
                modifierFlags: translationMods,
                timestamp: event.timestamp,
                windowNumber: event.windowNumber,
                context: nil,
                characters: PaneView.characters(event, modifiers: translationMods) ?? "",
                charactersIgnoringModifiers: event.charactersIgnoringModifiers ?? "",
                isARepeat: event.isARepeat,
                keyCode: event.keyCode) ?? event

            let action = event.isARepeat ? GHOSTTY_ACTION_REPEAT : GHOSTTY_ACTION_PRESS
            keyTextAccumulator = []
            defer { keyTextAccumulator = nil }
            let markedBefore = markedText.length > 0
            lastPerformKeyEvent = nil
            paneView.interpretKeyEvents([translationEvent])
            syncPreedit(clearIfNeeded: markedBefore)
            let composing = markedText.length > 0 || markedBefore
            let accumulated = keyTextAccumulator ?? []

            if markedBefore, !accumulated.isEmpty {
                for text in accumulated where !PaneView.isComposingControl(text, composing: composing) {
                    committedText(action, text)
                }
                // Arrows after a commit still move the cursor; a plain left arrow
                // is already accounted for by the IME.
                let replay: Bool = switch event.keyCode {
                case 0x7D, 0x7C, 0x7E: true
                case 0x7B: !event.modifierFlags.isDisjoint(with: [.shift, .control, .option, .command])
                default: false
                }
                if replay { _ = keyAction(action, event: event, translationMods: translationEvent.modifierFlags) }
            } else if !accumulated.isEmpty {
                for text in accumulated where !PaneView.isComposingControl(text, composing: composing) {
                    _ = keyAction(action, event: event, translationMods: translationEvent.modifierFlags, text: text)
                }
            } else if !PaneView.isComposingControl(event.characters, composing: composing) {
                _ = keyAction(
                    action,
                    event: event,
                    translationMods: translationEvent.modifierFlags,
                    text: PaneView.text(translationEvent),
                    composing: composing)
            }
        }

        func keyUp(paneView: PaneView, with event: NSEvent) {
            if paneView.webviewView != nil {
                guard paneView.acceptsKeyInput, webviewInterruptKey == event.keyCode else { return }
            }
            if webviewInterruptKey == event.keyCode { webviewInterruptKey = nil }
            #if KIDO_VISUAL
            paneView.visualKeyUps += 1
            #endif
            guard copyMode == nil else { return }
            _ = keyAction(GHOSTTY_ACTION_RELEASE, event: event)
        }

        func flagsChanged(paneView: PaneView, with event: NSEvent) {
            guard paneView.webviewView == nil else { return }
            updateContentHover(paneView: paneView, event.modifierFlags, point: paneView.convert(paneView.window?.mouseLocationOutsideOfEventStream ?? .zero, from: nil))
            let mod: ghostty_input_mods_e
            let rightMask: Int32?
            switch event.keyCode {
            case 0x39: (mod, rightMask) = (GHOSTTY_MODS_CAPS, nil)
            case 0x38: (mod, rightMask) = (GHOSTTY_MODS_SHIFT, nil)
            case 0x3C: (mod, rightMask) = (GHOSTTY_MODS_SHIFT, NX_DEVICERSHIFTKEYMASK)
            case 0x3B: (mod, rightMask) = (GHOSTTY_MODS_CTRL, nil)
            case 0x3E: (mod, rightMask) = (GHOSTTY_MODS_CTRL, NX_DEVICERCTLKEYMASK)
            case 0x3A: (mod, rightMask) = (GHOSTTY_MODS_ALT, nil)
            case 0x3D: (mod, rightMask) = (GHOSTTY_MODS_ALT, NX_DEVICERALTKEYMASK)
            case 0x37: (mod, rightMask) = (GHOSTTY_MODS_SUPER, nil)
            case 0x36: (mod, rightMask) = (GHOSTTY_MODS_SUPER, NX_DEVICERCMDKEYMASK)
            default: return
            }
            guard !hasMarkedText(), copyMode == nil else { return }
            let held = PaneView.mods(event.modifierFlags).rawValue & mod.rawValue != 0
            let sidePressed = rightMask.map { event.modifierFlags.rawValue & UInt($0) != 0 } ?? true
            _ = keyAction(held && sidePressed ? GHOSTTY_ACTION_PRESS : GHOSTTY_ACTION_RELEASE, event: event)
        }

        func bindingFlags(paneView: PaneView, _ event: NSEvent, mods: NSEvent.ModifierFlags) -> ghostty_binding_flags_e? {
            #if KIDO_VISUAL
            paneView.visualBindingQueries += 1
            #endif
            return keyBindingFlags(event, surface: surface, mods: mods)
        }

        func performKeyEquivalent(paneView: PaneView, with event: NSEvent) -> Bool {
            guard paneView.acceptsKeyInput, event.type == .keyDown else { return false }
            if paneView.webviewView != nil {
                guard paneView.webviewFocused else { return false }
                guard let action = fontBinding(event, surface: surface, config: paneView.runtime.config, queried: {
                    #if KIDO_VISUAL
                    paneView.visualBindingQueries += 1
                    #endif
                }) else { return false }
                return paneView.onFontAction(action)
            }
            guard paneView.window?.firstResponder === paneView else { return false }
            let mods = event.modifierFlags.intersection([.shift, .control, .option, .command])
            let chord = event.charactersIgnoringModifiers?.lowercased()
            if mods == [.command, .shift] && chord == "c" { toggleCopyMode(paneView: paneView, nil); return true }
            if copyMode != nil {
                if mods == .command, chord == "o" {
                    if case .entering = copyMode { return true }
                    if !paneView.canPrompt() { paneView.beep(); return true }
                }
                // AppKit's Edit menu adds Emoji & Symbols (fn-E), which a plain e also matches.
                if mods.contains(.command), mods != [.command] || chord != "c", NSApp.mainMenu?.performKeyEquivalent(with: event) == true { return true }
                copyKey(paneView: paneView, event)
                return true
            }

            if let binding = bindingFlags(paneView: paneView, event, mods: event.modifierFlags) {
                let flags = binding.rawValue
                if flags & GHOSTTY_BINDING_FLAGS_CONSUMED.rawValue != 0,
                   flags & (GHOSTTY_BINDING_FLAGS_ALL.rawValue | GHOSTTY_BINDING_FLAGS_PERFORMABLE.rawValue) == 0,
                   NSApp.mainMenu?.performKeyEquivalent(with: event) == true {
                    return true
                }
                keyDown(paneView: paneView, with: event)
                return true
            }

            let equivalent: String
            switch event.charactersIgnoringModifiers {
            case "\r":
                guard event.modifierFlags.contains(.control) else { return false }
                equivalent = "\r"
            case "/":
                guard event.modifierFlags.contains(.control),
                      event.modifierFlags.isDisjoint(with: [.shift, .command, .option]) else { return false }
                equivalent = "_"
            default:
                guard event.timestamp != 0 else { return false }
                guard !event.modifierFlags.isDisjoint(with: [.command, .control]) else {
                    lastPerformKeyEvent = nil
                    return false
                }
                if let last = lastPerformKeyEvent, last == event.timestamp {
                    lastPerformKeyEvent = nil
                    equivalent = event.characters ?? ""
                } else {
                    lastPerformKeyEvent = event.timestamp
                    return false
                }
            }
            guard let final = NSEvent.keyEvent(
                with: .keyDown,
                location: event.locationInWindow,
                modifierFlags: event.modifierFlags,
                timestamp: event.timestamp,
                windowNumber: event.windowNumber,
                context: nil,
                characters: equivalent,
                charactersIgnoringModifiers: equivalent,
                isARepeat: event.isARepeat,
                keyCode: event.keyCode) else { return false }
            keyDown(paneView: paneView, with: final)
            return true
        }

        func doCommand(paneView: PaneView, by selector: Selector) {
            guard paneView.webviewView == nil, paneView.acceptsKeyInput else { return }
            if copyMode == nil, let last = lastPerformKeyEvent, let current = NSApp.currentEvent, last == current.timestamp {
                NSApp.sendEvent(current)
            }
        }

        func syncPreedit(clearIfNeeded: Bool = true) {
            if markedText.length > 0 {
                let text = markedText.string
                ghostty_surface_preedit(surface, text, UInt(text.utf8.count))
            } else if clearIfNeeded {
                ghostty_surface_preedit(surface, nil, 0)
            }
        }

        func hasMarkedText() -> Bool { markedText.length > 0 }

        func markedRange() -> NSRange {
            markedText.length > 0 ? NSRange(location: 0, length: markedText.length) : NSRange()
        }

        func selectedRange() -> NSRange { NSRange() }

        func setMarkedText(paneView: PaneView, _ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
            guard paneView.webviewView == nil, paneView.acceptsKeyInput, copyMode == nil else { return }
            snapScroll()
            switch string {
            case let v as NSAttributedString: markedText = NSMutableAttributedString(attributedString: v)
            case let v as String: markedText = NSMutableAttributedString(string: v)
            default: return
            }
            if keyTextAccumulator == nil { syncPreedit() }
        }

        func unmarkText(paneView: PaneView) {
            guard paneView.webviewView == nil, paneView.acceptsKeyInput, markedText.length > 0 else { return }
            markedText.mutableString.setString("")
            syncPreedit()
        }

        func validAttributesForMarkedText() -> [NSAttributedString.Key] { [] }

        func attributedSubstring(forProposedRange range: NSRange, actualRange: NSRangePointer?) -> NSAttributedString? {
            nil
        }

        func characterIndex(for point: NSPoint) -> Int { 0 }

        func firstRect(paneView: PaneView, forCharacterRange range: NSRange, actualRange: NSRangePointer?) -> NSRect {
            snapScroll()
            var x = 0.0, y = 0.0, width = 0.0, height = 0.0
            ghostty_surface_ime_point(surface, &x, &y, &width, &height)
            return screenRect(paneView: paneView, NSRect(x: x, y: y - max(height, paneView.cell.height), width: width, height: max(height, paneView.cell.height)))
        }

        func insertText(paneView: PaneView, _ string: Any, replacementRange: NSRange) {
            guard paneView.webviewView == nil, paneView.acceptsKeyInput else { return }
            #if KIDO_VISUAL
            paneView.visualTextInputs += 1
            #endif
            guard copyMode == nil else { return }
            snapScroll()
            guard NSApp.currentEvent != nil else { return }
            let chars = switch string {
            case let v as NSAttributedString: v.string
            case let v as String: v
            default: ""
            }
            let hadMarkedText = hasMarkedText()
            unmarkText(paneView: paneView)
            if keyTextAccumulator != nil {
                keyTextAccumulator?.append(chars)
            } else if hadMarkedText, !chars.isEmpty {
                committedText(GHOSTTY_ACTION_PRESS, chars)
            } else {
                ghostty_surface_text_input(surface, chars, UInt(chars.utf8.count))
            }
        }

        isolated deinit {
            images?.stop()
            stopAutoscroll()
            closePaste()
            ghostty_surface_free(surface)
        }
    }
    @MainActor final class PageContent {
        enum Presentation { case unloaded, disabled(PagePlaceholder), webview(WebviewPaneView) }
        var presentation = Presentation.unloaded
    }
    enum Content: Sendable { case terminal(TerminalContent), page(PageContent) }
    nonisolated let paneContent: Content

    var pageTitle: () -> String = { "" }
    var pageMetric: () -> (font: Float, cell: CGSize) = { (0, .zero) }
    var onFontKey: (NSEvent) -> Bool = { _ in false }
    var webviewView: WebviewPaneView? {
        switch paneContent {
        case .terminal(let terminal): terminal.page
        case .page(let page): if case .webview(let view) = page.presentation { view } else { nil }
        }
    }
    private var pageHost: NSView? {
        switch paneContent {
        case .terminal(let terminal): terminal.page
        case .page(let page):
            switch page.presentation { case .unloaded: nil; case .disabled(let view): view; case .webview(let view): view }
        }
    }
    var inputResponder: NSResponder { pageHost ?? self }
    func captureContent(_ done: @escaping @MainActor (NSView?, NSImage?) -> Void) {
        if let browser = webviewView?.browser, !browser.isHiddenOrHasHiddenAncestor {
            let config = WKSnapshotConfiguration()
            config.afterScreenUpdates = false
            browser.takeSnapshot(with: config) { [weak browser] image, _ in done(browser, image) }
        } else if case .terminal(let terminal) = paneContent, pageHost == nil, let surface = terminal.installedSurface {
            let io = surface as IOSurface
            let copy = Task.detached { TerminalContent.renderedImage(io as IOSurfaceRef) }
            Task { [weak backing = terminal.backing] in
                let image = await copy.value
                guard let backing, let image else { return done(nil, nil) }
                done(backing, NSImage(cgImage: image, size: backing.bounds.size))
            }
        } else { done(nil, nil) }
    }
    var webviewFocused: Bool {
        guard let responder = window?.firstResponder as? NSView else { return false }
        if case .page = paneContent, responder === self { return true }
        guard let pageHost else { return false }
        return responder.isDescendant(of: pageHost)
    }
    var chromeViews: [NSView] { [pageHost].compactMap { $0 } + [copyLabel, reconnectCapsule, runtimePill, peopleCapsule] + [find, pausedCapsule].compactMap { $0 } }

    func updateSurface(_ surface: KoSchema.Surface, dataStore: @autoclosure () -> WKWebsiteDataStore = .nonPersistent(), hidden: Bool = false) {
        let path: String
        let serving: Bool
        switch (paneContent, surface) {
        case (.terminal, .terminal(let value)):
            guard runtime.values.webview.enabled, let page = value.webview?.page else { releaseWebview(); return }
            path = page.path
            serving = value.webview?.serving == true
        case (.page(let page), .page(let value)):
            if !runtime.values.webview.enabled {
                if case .disabled(let placeholder) = page.presentation {
                    placeholder.update(.disabled, title: pageTitle(), background: paperColor)
                    return
                }
                releaseWebview()
                let placeholder = PagePlaceholder()
                placeholder.pane = self
                placeholder.update(.disabled, title: pageTitle(), background: paperColor)
                placeholder.action = { [weak self] in
                    guard let self, let owner = window?.delegate as? WindowOwner else { return }
                    if host == .local { owner.notices.openConfiguration(URL(fileURLWithPath: runtime.configFile)) }
                    else { owner.notices.show("Open Configuration", "Open Kido's configuration on this Mac to enable pages.") }
                }
                page.presentation = .disabled(placeholder)
                installPageHost(placeholder)
                return
            }
            if case .disabled = page.presentation { releaseWebview() }
            path = value.page.path
            serving = value.serving
        case (.terminal, .page), (.page, .terminal): return
        }
        guard let client, hidden || !isHiddenOrHasHiddenAncestor || webviewView != nil else { return }
        if webviewView == nil {
            endCopy()
            unmarkText()
            find?.close()
            let view = WebviewPaneView(pane: self, client: client, dataStore: dataStore())
            switch paneContent { case .terminal(let terminal): terminal.page = view; terminal.backing.isHidden = true; case .page(let page): page.presentation = .webview(view) }
            installPageHost(view)
            if hidden { layoutPage() }
        }
        if !isHiddenOrHasHiddenAncestor { webviewView?.present(true) }
        webviewView?.updateTheme()
        webviewView?.update(path: path, serving: serving)
    }

    func layoutPage() {
        needsLayout = true
        layoutSubtreeIfNeeded()
        webviewView?.layoutSubtreeIfNeeded()
    }

    private func installPageHost(_ view: NSView) {
        needsLayout = true
        if let chrome = copyLabel.superview { chrome.addSubview(view, positioned: .below, relativeTo: copyLabel) }
        if window?.firstResponder === self { window?.makeFirstResponder(inputResponder) }
    }

    func releaseWebview() {
        guard let pageHost else { return }
        let focused = webviewFocused || find?.focused == true
        find?.close()
        webviewView?.close()
        pageHost.removeFromSuperview()
        switch paneContent {
        case .terminal(let terminal): terminal.page = nil; terminal.backing.isHidden = false
        case .page(let page):
            if case .disabled(let placeholder) = page.presentation { placeholder.cancel() }
            page.presentation = .unloaded
        }
        if case .terminal(let terminal) = paneContent { terminal.webviewInterruptKey = nil }
        needsLayout = true
        pageChanged()
        if focused { window?.makeFirstResponder(self) }
    }
    enum CopyMode { case entering(DispatchWorkItem), cursor, selecting, lines(anchor: (x: Int, y: Int), cursor: (x: Int, y: Int)) }
    var copyMode: CopyMode? {
        switch paneContent { case .terminal(let terminal): terminal.copyMode; case .page: nil }
    }
    fileprivate enum MouseDrag {
        case cell(anchor: (x: Int, y: Int), last: (x: Int, y: Int))
        case word(start: (x: Int, y: Int), end: (x: Int, y: Int), anchor: (x: Int, y: Int), last: (x: Int, y: Int))
        case line(row: Int, last: (x: Int, y: Int))

        var last: (x: Int, y: Int) {
            switch self {
            case .cell(_, let last), .word(_, _, _, let last), .line(_, let last): last
            }
        }

        func moved(to cell: (x: Int, y: Int)) -> MouseDrag {
            switch self {
            case .cell(let anchor, _): .cell(anchor: anchor, last: cell)
            case .word(let start, let end, let anchor, _): .word(start: start, end: end, anchor: anchor, last: cell)
            case .line(let row, _): .line(row: row, last: cell)
            }
        }
    }
    fileprivate struct CopyPress {
        var cell: (x: Int, y: Int)
        var clickCount: Int
        var latest: (x: Int, y: Int)
        var point: NSPoint
        var selection: ((x: Int, y: Int), (x: Int, y: Int))?

        mutating func move(to point: NSPoint, cell: (x: Int, y: Int)) {
            latest = cell
            self.point = point
        }
    }
    fileprivate enum LeftGesture {
        case pending(CopyPress), released(CopyPress), swallowed
        case content(NSPoint, ghostty_hit_s)
    }
    var copyingLines: Bool {
        switch paneContent { case .terminal(let terminal): terminal.copyingLines; case .page: false }
    }
    enum Freeze { case off, entering, frozen }
    var alternate: Bool {
        switch paneContent { case .terminal(let terminal): terminal.alternate; case .page: false }
    }
    var onAlternateChange: () -> Void = {}
    var mouseShape: ghostty_action_mouse_shape_e? {
        switch paneContent { case .terminal(let terminal): terminal.mouseShape; case .page: nil }
    }
    var mouseCursor: NSCursor {
        switch paneContent { case .terminal(let terminal): terminal.mouseCursor; case .page: .arrow }
    }

    weak var cursorHost: WindowView?

    func setMouseShape(_ shape: ghostty_action_mouse_shape_e) {
        switch paneContent {
        case .terminal(let terminal): terminal.setMouseShape(paneView: self, shape)
        case .page: break
        }
    }

    var terminalCursorRects: [CGRect] {
        switch paneContent { case .terminal(let terminal): terminal.cursorRects(paneView: self); case .page: [] }
    }

    private let copyLabel: Overlay
    private let reconnectCapsule: Overlay
    private let reconnectLabel = NSTextField(labelWithString: "")
    var outageBannerVisible: () -> Bool = { false }
    private let runtimePill: RuntimePill
    let peopleCapsule: PeopleCapsule
    var people: [PersonMark] = [] { didSet { if people != oldValue { peopleCapsule.show(people); needsLayout = true } } }
    // Where the pane runs, from the model; the pill shows it and the chrome draws its stripe.
    var runtimeMark: RuntimeMark? { didSet { if runtimeMark != oldValue { showRuntime(); webviewView?.updateTheme() } } }
    var runtimeFocused = true { didSet { if runtimeFocused != oldValue { showRuntime() } } }
    // The hover toolbar covers the pill's corner, so the pill gives way to it.
    var toolbarShown = false { didSet { if toolbarShown != oldValue { needsLayout = true } } }
    fileprivate struct ScrollGeometry {
        var position = ScrollPosition(retainedHistoryRows: 0, offset: 0, rows: 1)
        var captured = false
    }
    fileprivate struct OutputUpdate: Sendable {
        let position: ScrollPosition
        let alternate: Bool
        let captured: Bool
    }
    fileprivate struct OutputState {
        var latest: OutputUpdate?
        var completed = 0
        var capturing = false
        var requested = false
    }
    #if KIDO_VISUAL
    nonisolated var visualDecodedBytes: Int {
        switch paneContent { case .terminal(let terminal): terminal.decodedBytes.withLock { $0 }; case .page: 0 }
    }
    func setVisualAfterScrollerCapture(_ hook: (@Sendable () -> Void)?) -> Bool {
        switch paneContent { case .terminal(let terminal): terminal.visualAfterScrollerCapture = hook; return true; case .page: return false }
    }
    var visualHoldScrollbarAction = false
    var visualScrollerOffset: Int? {
        switch paneContent { case .terminal(let terminal): terminal.scrollGeometry.position.offset; case .page: nil }
    }
    var visualScrollerIdle: Bool {
        switch paneContent { case .terminal(let terminal): terminal.outputUpdate.withLock { $0.latest == nil && !$0.capturing && !$0.requested }; case .page: true }
    }
    #endif
    nonisolated var scrollTarget: Int? {
        switch paneContent { case .terminal(let terminal): terminal.scrollTarget; case .page: nil }
    }
    nonisolated private var scrollDistance: Double? {
        switch paneContent { case .terminal(let terminal): terminal.scrollDistance; case .page: nil }
    }
    nonisolated var frozen: Bool {
        switch paneContent { case .terminal(let terminal): terminal.feed.withLock { $0.freeze != .off }; case .page: false }
    }
    @objc func reloadPage(_ sender: Any? = nil) { webviewView?.reload() }
    @objc func resumePage(_ sender: Any? = nil) { webviewView?.whenRunning {} }

    private func whenPageRuns(_ body: @escaping () -> Void) {
        if let webviewView { webviewView.whenRunning(body) } else { body() }
    }

    @objc func showFind(_ sender: Any? = nil) {
        if case .entering = copyMode { return }
        whenPageRuns { [weak self] in
            guard let self, !isHiddenOrHasHiddenAncestor else { return }
            snapScroll()
            openFind(navigate: false)
            window?.makeFirstResponder(find?.field)
        }
    }

    private func openFind(navigate: Bool) {
        if case .page = paneContent, webviewView == nil { return }
        guard find == nil else { return }
        let bar = PaneFind(self, runtime: runtime)
        find = bar
        guard case .terminal(let terminal) = paneContent, let query = terminal.copyFind.query else { return }
        terminal.copyFind.query = nil
        bar.field.stringValue = query
        bar.search(navigate: navigate)
    }

    static func owner(_ responder: NSResponder?) -> PaneView? {
        var view = responder as? NSView
        while let current = view {
            if let pane = current as? PaneView { return pane }
            view = (current as? PaneCapsule)?.pane ?? (current as? WebviewPaneView)?.pane ?? (current as? PagePlaceholder)?.pane ?? current.superview
        }
        guard let content = ((responder as? NSView)?.window as? FloatWindow)?.content else { return nil }
        return content.subviews.compactMap { $0 as? PaneView }.first { $0.pane == content.pane }
    }

    @objc func findNext(_ sender: Any? = nil) { snapScroll(); find?.next() }
    @objc func findPrevious(_ sender: Any? = nil) { snapScroll(); find?.previous() }


    struct ScrollPosition: Sendable {
        let retainedHistoryRows: Int
        let offset: Int
        let rows: Int
    }

    func refreshScroller() {
        switch paneContent {
        case .terminal(let terminal): terminal.refreshScroller(paneView: self)
        case .page: break
        }
    }



    func requestScroll(_ distance: Int) {
        switch paneContent {
        case .terminal(let terminal): terminal.requestScroll(paneView: self, distance)
        case .page: break
        }
    }



    nonisolated func clearScrollTarget() {
        switch paneContent { case .terminal(let terminal): terminal.clearScrollTarget(); case .page: break }
    }


    func snapScroll() {
        switch paneContent {
        case .terminal(let terminal): terminal.snapScroll()
        case .page: break
        }
    }

    #if KIDO_STRESS || KIDO_VISUAL
    var visualCopyLabel: String? { copyLabel.isHidden ? nil : (copyLabel.subviews[0] as? NSTextField)?.stringValue }
    var visualReconnectLabel: String? { visibleReconnectText }
    func visualViewOpening() {
        if case .terminal(let terminal) = paneContent { terminal.inputOpening(owner: self) }
    }
    func visualViewLink(_ code: ko_code) {
        if case .terminal(let terminal) = paneContent { terminal.viewEvent(.link(code: code, message: "visual test"), owner: self) }
    }
    var visualPressed: Int {
        switch paneContent { case .terminal(let terminal): terminal.pressed.count; case .page: 0 }
    }
    var wheelRowHeight: CGFloat? {
        switch paneContent { case .terminal(let terminal): terminal.rowHeight; case .page: nil }
    }
    var wheelDistance: Double? { scrollDistance }
    #if KIDO_VISUAL
    var renderedImage: CGImage? {
        switch paneContent { case .terminal(let terminal): terminal.installedSurface.flatMap(TerminalContent.renderedImage); case .page: nil }
    }
    #endif
    var renderedPixels: Data? {
        switch paneContent { case .terminal(let terminal): terminal.installedSurface.flatMap(TerminalContent.renderedPixels); case .page: nil }
    }
    #endif

    #if KIDO_VISUAL
    private(set) var visualSwallowedDrags = 0
    #endif

    func resetScroll() {
        switch paneContent {
        case .terminal(let terminal): terminal.resetScroll()
        case .page: break
        }
    }


    override func layout() {
        super.layout()
        switch paneContent {
        case .terminal(let content):
            let drawn = convertFromBacking(NSSize(width: Int(content.geometry.pixels.width), height: Int(content.geometry.pixels.height)))
            let height = drawn.height + content.renderInsets.top + content.renderInsets.bottom
            content.backing.frame = NSRect(x: 0, y: bounds.height - height, width: drawn.width, height: height)
            content.rowHeight = cell.height
            content.presentScroll()
        case .page: break
        }
        guard let parent = copyLabel.superview else { return }
        let chrome = parent.bounds
        if let pageHost, let paneChrome = parent as? PaneChrome {
            pageHost.frame = CGRect(x: 0, y: paneChrome.stripe, width: chrome.width, height: max(0, chrome.height - paneChrome.stripe))
        }
        let capsule = min(420, max(200, chrome.width - 16))
        find?.frame = NSRect(x: chrome.width - 8 - capsule, y: 8, width: capsule, height: 32)
        pausedCapsule?.place(paneWidth: chrome.width, find: find?.frame)
        let copy = copyLabel.subviews[0]
        copy.frame = NSRect(origin: NSPoint(x: 7, y: 4), size: copy.fittingSize)
        let copyWidth = copy.frame.width + 14
        let copyEnd = copyLabel.isHidden ? 8 : 8 + copyWidth + 6
        let reconnectSize = reconnectCapsule.isHidden ? nil : reconnectLabel.fittingSize
        let reconnectWidth = reconnectSize.map { ceil($0.width) + 14 } ?? 0
        let obstacles = parent.subviews.filter { ($0 is PaneFind || $0 is PausedCapsule || ($0 is PaneToolbar && toolbarShown)) && !$0.isHidden }
        let right = obstacles.map { $0.frame.minX - 6 }.min() ?? chrome.width - 8
        let y: CGFloat = !obstacles.isEmpty && right - copyEnd < max(72, reconnectWidth) ? (pausedCapsule?.row == .second ? 88 : 48) : 8
        copyLabel.frame = NSRect(x: 8, y: y, width: copyWidth, height: 22)
        if let reconnectSize {
            reconnectCapsule.frame = NSRect(x: copyEnd, y: y, width: reconnectWidth, height: 22)
            reconnectLabel.frame = NSRect(x: 7, y: (22 - reconnectSize.height) / 2, width: ceil(reconnectSize.width), height: reconnectSize.height)
        }
        let width = runtimePill.fittingWidth
        runtimePill.frame = NSRect(x: chrome.width - 8 - width, y: 8, width: width, height: RuntimePill.height)
        runtimePill.isHidden = runtimeMark == nil || find != nil || toolbarShown
            || (!copyLabel.isHidden && runtimePill.frame.minX < copyLabel.frame.maxX + 8)
            || (!reconnectCapsule.isHidden && runtimePill.frame.minX < reconnectCapsule.frame.maxX + 8)
            || pausedCapsule.map { runtimePill.frame.minX < $0.frame.maxX + 8 } == true
        if let paneChrome = parent as? PaneChrome, let toolbar = parent.subviews.first(where: { $0 is PaneToolbar }) { toolbar.frame = paneChrome.toolbarFrame }
        placePeople(in: parent)
    }

    private func placePeople(in parent: NSView) {
        peopleCapsule.isHidden = people.isEmpty
        guard !people.isEmpty else { return }
        var y: CGFloat = find == nil ? 8 : 48
        let toolbar = toolbarShown ? parent.subviews.first { $0 is PaneToolbar && !$0.isHidden } : nil
        func room() -> (left: CGFloat, right: CGFloat) {
            let right = toolbar.map { $0.frame.minX - 6 } ?? (runtimePill.isHidden || runtimePill.frame.maxY <= y ? parent.bounds.width - 8 : runtimePill.frame.minX - 6)
            let row = NSRect(x: 0, y: y, width: parent.bounds.width, height: PeopleCapsule.height)
            let left = [copyLabel, reconnectCapsule].filter { !$0.isHidden && $0.frame.intersects(row) }.map { $0.frame.maxX + 6 }.max() ?? 8
            return (left, right)
        }
        func frame() -> NSRect {
            let (left, right) = room()
            let width = peopleCapsule.width(within: right - left)
            return NSRect(x: right - width, y: y, width: width, height: PeopleCapsule.height)
        }
        if let paused = pausedCapsule, paused.frame.intersects(frame()) { y += 40 }
        if frame().width == 0, !runtimePill.isHidden { runtimePill.isHidden = true }
        peopleCapsule.frame = frame()
        peopleCapsule.needsLayout = true
        peopleCapsule.isHidden = peopleCapsule.frame.width == 0
    }

    private var visibleReconnectText: String? { reconnectCapsule.isHidden ? nil : reconnectLabel.stringValue }

    func refreshReconnect() {
        let text: String? = if case .terminal(let terminal) = paneContent, let capsule = terminal.reconnecting, !outageBannerVisible() { capsule } else { nil }
        guard text != visibleReconnectText else { return }
        reconnectCapsule.isHidden = text == nil
        if let text { reconnectLabel.stringValue = text }
        needsLayout = true
    }

    private func showRuntime() {
        runtimePill.show(runtimeMark, focused: runtimeFocused)
        needsLayout = true
    }

    // Freed in deinit, so the last reference must be dropped on the main
    // thread, after the view that feeds it closed.
    nonisolated var surface: ghostty_surface_t? {
        switch paneContent { case .terminal(let terminal): terminal.surface; case .page: nil }
    }

    // The pane's view on the server: its decoder thread is the only writer of the surface's terminal.
    var koView: KoView? {
        switch paneContent { case .terminal(let terminal): terminal.view; case .page: nil }
    }
    var restoring: Bool {
        switch paneContent { case .terminal(let terminal): terminal.restoring; case .page: false }
    }
    // Copy mode freezes the surface: the feed that arrives meanwhile is dropped and asks for a
    // new snapshot when copy mode ends. `parsing` counts the feeds that run.

    var resizeDebug: String {
        switch paneContent { case .terminal(let terminal): terminal.resizeDebug(owner: self); case .page: "page frame=\(frame)" }
    }

    #if KIDO_VISUAL || KIDO_STRESS
    func wheelEvent(y: Int32, x: Int32 = 0, precise: Bool = true, shift: Bool = false, band: Int = 0, momentum: Int64 = 0) -> NSEvent? {
        guard case .terminal(let terminal) = paneContent else { return nil }
        let renderInsets = terminal.renderInsets
        guard let cg = CGEvent(scrollWheelEvent2Source: nil, units: precise ? .pixel : .line,
                               wheelCount: 2, wheel1: y, wheel2: x, wheel3: 0),
              let initial = NSEvent(cgEvent: cg) else { return nil }
        cg.flags = shift ? .maskShift : []
        cg.setIntegerValueField(.scrollWheelEventIsContinuous, value: precise ? 1 : 0)
        cg.setIntegerValueField(.scrollWheelEventMomentumPhase, value: momentum)
        let local = NSPoint(x: cell.width / 2, y: band > 0 ? bounds.height - renderInsets.top / 2
            : band < 0 ? renderInsets.bottom / 2 : bounds.height - renderInsets.top - cell.height / 2)
        let point = convert(local, to: nil)
        cg.location = CGPoint(x: cg.location.x + point.x - initial.locationInWindow.x,
                              y: cg.location.y - point.y + initial.locationInWindow.y)
        return NSEvent(cgEvent: cg)
    }
    #endif

    #if KIDO_VISUAL
    // What the surface writes, for a pane that no server view feeds.
    var visualInput: ((Data) -> Void)?
    var visualDroppedWhileFrozen: Bool {
        switch paneContent { case .terminal(let terminal): terminal.feed.withLock { $0.dirty }; case .page: false }
    }
    // The bytes that frozen copy mode dropped.
    nonisolated var visualDropped: Int {
        switch paneContent { case .terminal(let terminal): terminal.visualDropped.withLock { $0 }; case .page: 0 }
    }
    // The OSC 2 titles that the surface parsed: fences for what a test wrote to the pane.
    var visualTitles: [String] = []
    // What the surface sent to the server, and the snapshots that it restored.
    var visualSent: [Data] = []
    var visualRestores = 0
    var visualClipboardPending: Bool {
        switch paneContent { case .terminal(let terminal): terminal.clipboard != nil; case .page: false }
    }
    var visualPendingImageFrames: Int { surface?.kittyPendingFrames.count ?? 0 }
    var visualText: String {
        guard let surface else { return "" }
        var text = ghostty_text_s()
        let selection = ghostty_selection_s(
            top_left: ghostty_point_s(tag: GHOSTTY_POINT_SCREEN, coord: GHOSTTY_POINT_COORD_TOP_LEFT, x: 0, y: 0),
            bottom_right: ghostty_point_s(tag: GHOSTTY_POINT_SCREEN, coord: GHOSTTY_POINT_COORD_BOTTOM_RIGHT, x: 0, y: 0),
            rectangle: false)
        guard ghostty_surface_read_text(surface, selection, &text), let bytes = text.text else { return "" }
        defer { ghostty_surface_free_text(surface, &text) }
        return String(decoding: UnsafeRawBufferPointer(start: bytes, count: Int(text.text_len)), as: UTF8.self)
    }
    // Holds copy mode in its entry, as a feed that runs would.
    var visualHoldCopyEntry = false
    func visualReleaseCopyEntry() {
        visualHoldCopyEntry = false
        if case .terminal(let terminal) = paneContent { terminal.completeEntry(paneView: self) }
    }
    var visualBeeps = 0
    var visualScrollerRefreshes = 0
    var visualCaptured: Bool {
        switch paneContent { case .terminal(let terminal): terminal.scrollGeometry.captured; case .page: false }
    }
    var visualPasteEventExpired: Bool {
        switch paneContent { case .terminal(let terminal): terminal.pasteEvent.map { DispatchTime.now() >= $0.deadline } ?? true; case .page: true }
    }
    func visualRefuseInput() {
        if case .terminal(let terminal) = paneContent { terminal.acceptingInput = false }
    }
    static var renderOffscreen = false
    var visualSurfaceFocused: Bool {
        switch paneContent { case .terminal(let terminal): terminal.surfaceFocus == true; case .page: false }
    }
    var visualInstalledPixels: CGSize? {
        switch paneContent { case .terminal(let terminal): terminal.installedPixels; case .page: nil }
    }
    var visualResizeIntent: Bool {
        switch paneContent { case .terminal(let terminal): terminal.resizeIntent; case .page: false }
    }
    var visualTerminalFrame: CGRect? {
        switch paneContent { case .terminal(let terminal): terminal.backing.frame; case .page: nil }
    }
    var visualTerminalHidden: Bool {
        switch paneContent { case .terminal(let terminal): terminal.backing.layer?.isHidden == true; case .page: false }
    }
    var visualScrollerRows: Int? {
        switch paneContent { case .terminal(let terminal): terminal.scrollGeometry.position.retainedHistoryRows; case .page: nil }
    }
    var visualReady: Bool {
        switch paneContent { case .terminal(let terminal): !terminal.restoring && terminal.scrollPending == nil; case .page: true }
    }
    var visualState: String {
        switch paneContent {
        case .terminal(let terminal): "insets=\(terminal.renderInsets.top),\(terminal.renderInsets.bottom) find=\(find != nil) alternate=\(terminal.alternate) scroll=\(String(describing: terminal.scrollDistance))"
        case .page: "page find=\(find != nil)"
        }
    }
    func visualScroll(_ distance: Double) {
        if case .terminal(let terminal) = paneContent { terminal.requestScrollDistance(paneView: self) { _ in distance } }
    }
    @discardableResult func visualFrame(_ completion: @escaping (ghostty_render_presentation_status_e) -> Void) -> Bool {
        switch paneContent { case .terminal(let terminal): terminal.visualFrame(completion); return true; case .page: return false }
    }
    #endif

    func retryImages() {
        switch paneContent { case .terminal(let terminal): terminal.images?.retry(); case .page: break }
    }
    private var eventMonitor: Any?
    let runtime: GhosttyRuntime
    private var surfaceScale: CGFloat
    private weak var client: KoClient?
    var acceptingInput: Bool {
        switch paneContent { case .terminal(let terminal): terminal.acceptingInput; case .page: !disposed }
    }
    private var acceptsKeyInput: Bool { acceptingInput && (window as? OwnerWindow)?.allowsPaneInput != false && (window as? OwnerWindow)?.covered != true }
    private(set) var disposed = false

    func dispose() {
        releaseWebview()
        guard !disposed else { return }
        disposed = true
        _ = (window?.delegate as? WindowOwner)?.cancelUploads(self)
        if case .terminal(let terminal) = paneContent { terminal.dispose(paneView: self) }
        find?.close()
        if let eventMonitor { NSEvent.removeMonitor(eventMonitor); self.eventMonitor = nil }
    }

    var webviewInterruptKey: UInt16? {
        switch paneContent { case .terminal(let terminal): terminal.webviewInterruptKey; case .page: nil }
    }

    // Ghostty calls back on its renderer and IO threads too, where a strong
    // reference to the view could be its last.
    static func callbackOwner(_ userdata: UnsafeMutableRawPointer?) -> PaneView? {
        guard let userdata else { return nil }
        return Unmanaged<CallbackContext>.fromOpaque(userdata).takeUnretainedValue().owner
    }

    nonisolated static func onMain(_ userdata: UnsafeMutableRawPointer?, _ body: @escaping @MainActor (PaneView) -> Void) {
        guard let userdata else { return }
        Unmanaged<CallbackContext>.fromOpaque(userdata)._withUnsafeGuaranteedRef { context in
            DispatchQueue.main.async { [weak context] in guard let view = context?.owner, !view.disposed else { return }; body(view) }
        }
    }

    init?(runtime: GhosttyRuntime, pane: PaneID, font: Float, host: Host = .local, scale: CGFloat = NSScreen.main?.backingScaleFactor ?? 2, surface: KoSchema.Surface = .terminal(.init())) {
        let context = CallbackContext(host: host, pane: pane)
        callbackContext = context
        switch surface {
        case .terminal:
            guard let terminal = TerminalContent(runtime: runtime, font: font, scale: scale, context: context) else { return nil }
            paneContent = .terminal(terminal)
        case .page: paneContent = .page(PageContent())
        }
        surfaceScale = scale
        self.runtime = runtime
        copyLabel = Overlay(runtime: runtime, radius: 8)
        reconnectCapsule = Overlay(runtime: runtime, radius: 8)
        runtimePill = RuntimePill(runtime: runtime)
        peopleCapsule = PeopleCapsule(runtime: runtime)
        super.init(frame: Self.initialFrame)
        context.owner = self
        wantsLayer = true
        layer?.masksToBounds = true
        copyLabel.addSubview(NSTextField(labelWithString: ""))
        copyLabel.isHidden = true
        reconnectLabel.font = .systemFont(ofSize: 11)
        reconnectLabel.textColor = Chrome.inkSecondary
        reconnectCapsule.addSubview(reconnectLabel)
        reconnectCapsule.isHidden = true
        runtimePill.pane = self
        runtimePill.isHidden = true
        peopleCapsule.pane = self
        guard case .terminal(let content) = paneContent else { installInputMonitor(); updatePaper(); return }
        let terminal = content.backing
        let scroller = content.scroller
        let surface = content.surface
        let this = Unmanaged.passUnretained(content.context).toOpaque()
        terminal.frame = bounds
        addSubview(terminal)
        // Ghostty does not mark config.font_size as adjusted; a reload replaces it.
        if font > 0 { setFontSize(font) }
        syncFocus()
        _ = ghostty_surface_set_render_presented_callback(surface, { @Sendable userdata, token in
            PaneView.onMain(userdata) { pane in
                switch pane.paneContent { case .terminal(let terminal): terminal.rendered(token, status: GHOSTTY_RENDER_PRESENTATION_PRESENTED); case .page: break }
            }
        }, this)
        _ = ghostty_surface_set_render_failed_callback(surface, { @Sendable userdata, token, status in
            PaneView.onMain(userdata) { pane in
                switch pane.paneContent { case .terminal(let terminal): terminal.rendered(token, status: status); case .page: break }
            }
        }, this)
        scroller.alphaValue = 0
        scroller.isHidden = true
        scroller.begin = { [weak self] in self?.snapScroll() }
        scroller.jump = { [weak self] in self?.requestScroll($0) }
        ghostty_surface_set_color_scheme(surface, runtime.colorScheme)
        // The callback must not reenter the surface (ghostty.h).
        _ = ghostty_surface_set_font_size_action_callback(surface, { userdata, _, _, points, _, _ in
            PaneView.onMain(userdata) { pane in
                pane.reflow { pane.onFontChange(points) }
            }
        }, this)
        updateTrackingAreas()
        registerForDraggedTypes([.fileURL] + NSFilePromiseReceiver.readableDraggedTypes.map { NSPasteboard.PasteboardType($0) })
        installInputMonitor()
    }

    private func installInputMonitor() {
        // AppKit sends no keyUp through the responder chain while Command is
        // held, and delivers no first click to a view without acceptsFirstMouse
        // (SurfaceView_AppKit.swift, localEventLeftMouseDown).
        let monitor: (NSEvent) -> NSEvent? = { [weak self] event in
            guard let self, let window, event.window === window, (window as? OwnerWindow)?.covered != true else { return event }
            switch event.type {
            case .leftMouseDown:
                if let pageHost, window.attachedSheet == nil,
                   let hit = window.contentView?.superview?.hitTest(event.locationInWindow), hit.isDescendant(of: pageHost) {
                    onSelect()
                    window.makeFirstResponder(inputResponder)
                    syncFocus()
                    return event
                }
                if acceptsKeyInput, window.attachedSheet == nil, !(NSApp.isActive && window.isKeyWindow), window.firstResponder !== self,
                   window.contentView?.superview?.hitTest(event.locationInWindow) === self {
                    window.makeFirstResponder(self)
                    onSelect()
                }
                return event
            default:
                guard acceptsKeyInput, event.modifierFlags.contains(.command), window.firstResponder === self else { return event }
                keyUp(with: event)
                return nil
            }
        }
        #if KIDO_VISUAL
        visualEventMonitor = monitor
        #endif
        eventMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyUp, .leftMouseDown], handler: monitor)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    isolated deinit {
        releaseWebview()
        if let eventMonitor { NSEvent.removeMonitor(eventMonitor) }
        if case .terminal(let terminal) = paneContent {
            terminal.images?.stop()
            terminal.stopAutoscroll()
            terminal.closePaste()
            terminal.detach(owner: nil)
        }
    }

    // The view feeds the surface from its decoder thread, which gives the grid the snapshot's size
    // and then the server's resizes.
    func attach(_ client: KoClient) {
        guard !disposed else { return }
        self.client = client
        switch paneContent { case .terminal(let terminal): terminal.attach(client, owner: self); case .page: break }
    }

    func detach() {
        switch paneContent { case .terminal(let terminal): terminal.detach(owner: self); case .page: break }
    }

    @discardableResult nonisolated func feed(_ bytes: UnsafeRawBufferPointer) -> Bool {
        switch paneContent { case .terminal(let terminal): terminal.process(bytes); case .page: false }
    }

    func refreshScrollerAfterRender() {
        guard case .terminal(let terminal) = paneContent, terminal.scrollTarget == nil else { return }
        terminal.outputUpdate.withLock { $0.requested = true }
        terminal.captureScrollerIfNeeded(paneView: self)
    }



    @discardableResult nonisolated func feed(_ data: Data) -> Bool {
        data.withUnsafeBytes { feed($0) }
    }

    var font: Float {
        switch paneContent { case .terminal(let terminal): ghostty_surface_font_size(terminal.surface); case .page: pageMetric().font }
    }

    var contentScale: CGFloat {
        #if KIDO_VISUAL
        if let visualScale { return visualScale }
        #endif
        return window?.backingScaleFactor ?? surfaceScale
    }

    var cell: CGSize {
        switch paneContent {
        case .terminal(let terminal):
            let size = ghostty_surface_size(terminal.surface)
            return NSSize(width: CGFloat(size.cell_width_px) / contentScale, height: CGFloat(size.cell_height_px) / contentScale)
        case .page: return pageMetric().cell
        }
    }

    func beginResizeIntent(gesture: Bool = true) {
        switch paneContent { case .terminal(let terminal): terminal.beginResizeIntent(gesture: gesture, owner: self); case .page: break }
    }

    func endResizeIntent() {
        switch paneContent { case .terminal(let terminal): terminal.endResizeIntent(owner: self); case .page: break }
    }

    var shiftedBackground = false { didSet { updatePaper() } }
    var transparentPaper = false {
        didSet { if transparentPaper != oldValue { reloadConfig() } }
    }

    var paperColor: NSColor { shiftedBackground ? runtime.unfocusedPaper : runtime.background }

    func updatePaper() {
        runtimePill.needsLayout = true
        peopleCapsule.needsLayout = true
        layer?.backgroundColor = paperColor.cgColor
        switch paneContent {
        case .terminal(let terminal): terminal.page?.updateTheme()
        case .page(let page):
            switch page.presentation {
            case .unloaded: break
            case .disabled(let placeholder): placeholder.update(.disabled, title: pageTitle(), background: paperColor)
            case .webview(let view): view.updateTheme()
            }
        }
    }

    func setFontSize(_ points: Float) {
        switch paneContent { case .terminal(let terminal): terminal.setFontSize(points); case .page: onFontChange(points) }
    }

    func reloadConfig(font: Float? = nil) {
        updatePaper()
        switch paneContent { case .terminal(let terminal): terminal.reloadConfig(font: font, owner: self); case .page: webviewView?.updateTheme() }
    }

    // A font change changes the cell, not the grid: the surface keeps the server's grid, and the new
    // pixel size reaches the server as the window's size.
    func reflow(_ change: @escaping @MainActor () -> Void) {
        if case .page = paneContent { change(); webviewView?.updateTheme(); return }
        beginResizeIntent(gesture: false)
        change()
        refreshCell()
    }

    // The surface's cell after a change that main made; the decoder hands over every grid.
    private func refreshCell() {
        switch paneContent { case .terminal(let terminal): terminal.refreshCell(owner: self); case .page: break }
    }

    // MARK: - Copy mode

    @objc func toggleCopyMode(_ sender: Any?) {
        switch paneContent {
        case .terminal(let terminal): terminal.toggleCopyMode(paneView: self, sender)
        case .page: break
        }
    }


    private func beep() {
        #if KIDO_VISUAL
        visualBeeps += 1
        #else
        NSSound.beep()
        #endif
    }



    func endCopy() {
        switch paneContent {
        case .terminal(let terminal): terminal.endCopy(paneView: self)
        case .page: break
        }
    }





    func copyMove(_ name: String, to point: (x: Int, y: Int)? = nil) {
        switch paneContent {
        case .terminal(let terminal): terminal.copyMove(paneView: self, name, to: point)
        case .page: break
        }
    }

    // MARK: - Clipboard

    // A request is completed exactly once; an empty completion refuses it.


    func listClipboard(_ state: UnsafeMutableRawPointer) {
        switch paneContent {
        case .terminal(let terminal): terminal.listClipboard(paneView: self, state)
        case .page: break
        }
    }

    func receiveClipboardRead(_ read: KoClipboardRead) {
        switch paneContent {
        case .terminal(let terminal): terminal.receiveClipboardRead(paneView: self, read)
        case .page: client?.answerClipboard(id: read.id, contents: nil)
        }
    }



    var clipboardOnTime: Bool {
        switch paneContent { case .terminal(let terminal): terminal.clipboardOnTime; case .page: false }
    }

    func expireClipboard() {
        switch paneContent {
        case .terminal(let terminal): terminal.expireClipboard(paneView: self)
        case .page: break
        }
    }


    func finishClipboard(_ granted: Bool) {
        switch paneContent {
        case .terminal(let terminal): terminal.finishClipboard(paneView: self, granted)
        case .page: break
        }
    }

    func invalidateClipboard() {
        switch paneContent {
        case .terminal(let terminal): terminal.invalidateClipboard(paneView: self)
        case .page: break
        }
    }

    var pasting: String? {
        switch paneContent { case .terminal(let terminal): terminal.pasting; case .page: nil }
    }

    func paste(_ text: String) {
        switch paneContent {
        case .terminal(let terminal): terminal.paste(paneView: self, text)
        case .page: break
        }
    }

    func pasteImage() -> Bool {
        return switch paneContent {
        case .terminal(let terminal): terminal.pasteImage(paneView: self)
        case .page: false
        }
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        return switch paneContent {
        case .terminal(let terminal): terminal.draggingEntered(paneView: self, sender)
        case .page: []
        }
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        return switch paneContent {
        case .terminal(let terminal): terminal.performDragOperation(paneView: self, sender)
        case .page: false
        }
    }

    func confirmPaste(_ text: String, _ state: UnsafeMutableRawPointer) {
        switch paneContent {
        case .terminal(let terminal): terminal.confirmPaste(paneView: self, text, state)
        case .page: break
        }
    }

    // MARK: - NSView

    override var acceptsFirstResponder: Bool { true }

    private func setSurfaceFocus(_ focused: Bool) {
        switch paneContent { case .terminal(let terminal): terminal.setSurfaceFocus(focused, owner: self); case .page: break }
    }

    func syncFocus() {
        setSurfaceFocus(window === OwnerWindow.keyWindow && (window?.firstResponder === self || webviewFocused))
    }

    override func becomeFirstResponder() -> Bool {
        if let pageHost { return window?.makeFirstResponder(pageHost) == true }
        let result = super.becomeFirstResponder()
        if result {
            note("pane \(pane) became first responder")
            syncFocus()
        }
        return result
    }

    override func resignFirstResponder() -> Bool {
        snapScroll()
        let result = super.resignFirstResponder()
        if result {
            note("pane \(pane) resigned first responder")
            setSurfaceFocus(false)
        }
        return result
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        syncFocus()
        viewDidChangeBackingProperties()
        let center = NotificationCenter.default
        center.removeObserver(self, name: NSWindow.didChangeOcclusionStateNotification, object: nil)
        center.removeObserver(self, name: NSWindow.didChangeScreenNotification, object: nil)
        if let window {
            center.addObserver(
                self, selector: #selector(present), name: NSWindow.didChangeOcclusionStateNotification, object: window)
            center.addObserver(self, selector: #selector(present), name: NSWindow.didChangeScreenNotification, object: window)
        }
        present()
    }

    override func viewDidHide() {
        super.viewDidHide()
        present()
    }

    override func viewDidUnhide() {
        super.viewDidUnhide()
        present()
    }

    @objc private func present() {
        switch paneContent { case .terminal(let terminal): terminal.present(owner: self); case .page: break }
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        guard let window else { return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        layer?.contentsScale = window.backingScaleFactor
        CATransaction.commit()
        switch paneContent {
        case .page:
            onCellChange()
            webviewView?.updateTheme()
            return
        case .terminal(let terminal): terminal.changeBacking(owner: self)
        }
    }

    override func updateTrackingAreas() {
        trackingAreas.forEach { removeTrackingArea($0) }
        addTrackingArea(NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .mouseMoved, .inVisibleRect, .activeAlways],
            owner: self))
        super.updateTrackingAreas()
    }

    @objc func runCommand(_ sender: NSMenuItem) {
        #if KIDO_VISUAL
        visualMenuCommands += 1
        #endif
        guard let command = sender.representedObject as? PaneCommand else { return }
        onCommand(command)
    }

    // MARK: - Mouse

    func inRenderBand(_ point: NSPoint) -> Bool {
        return switch paneContent {
        case .terminal(let terminal): terminal.inRenderBand(paneView: self, point)
        case .page: false
        }
    }











    func readSelection() -> String {
        return switch paneContent {
        case .terminal(let terminal): terminal.readSelection()
        case .page: ""
        }
    }


    var hasSelection: Bool {
        switch paneContent { case .terminal(let terminal): terminal.hasSelection; case .page: false }
    }







    private static func contentModifiers(_ flags: NSEvent.ModifierFlags) -> Bool {
        flags.intersection([.shift, .command, .control, .option]) == [.shift, .command]
    }



    override func mouseDown(with event: NSEvent) {
        switch paneContent {
        case .terminal(let terminal): terminal.mouseDown(paneView: self, with: event)
        case .page: break
        }
    }

    private static func copyPress(_ event: NSEvent) -> Bool {
        event.buttonNumber == 0
            && event.modifierFlags.intersection([.shift, .control, .option, .command]) == [.shift]
    }






    override func mouseUp(with event: NSEvent) {
        switch paneContent {
        case .terminal(let terminal): terminal.mouseUp(paneView: self, with: event)
        case .page: break
        }
    }

    override func rightMouseDown(with event: NSEvent) {
        switch paneContent {
        case .terminal(let terminal): terminal.rightMouseDown(paneView: self, with: event, fallback: { super.rightMouseDown(with: event) })
        case .page: break
        }
    }

    func selectForMenu(_ event: NSEvent) {
        switch paneContent {
        case .terminal(let terminal): terminal.selectForMenu(paneView: self, event)
        case .page: break
        }
    }

    override func rightMouseUp(with event: NSEvent) {
        switch paneContent {
        case .terminal(let terminal): terminal.rightMouseUp(paneView: self, with: event)
        case .page: break
        }
    }

    override func otherMouseDown(with event: NSEvent) {
        switch paneContent {
        case .terminal(let terminal): terminal.otherMouseDown(paneView: self, with: event)
        case .page: break
        }
    }
    override func otherMouseUp(with event: NSEvent) {
        switch paneContent {
        case .terminal(let terminal): terminal.otherMouseUp(paneView: self, with: event)
        case .page: break
        }
    }
    override func mouseEntered(with event: NSEvent) {
        switch paneContent {
        case .terminal(let terminal): terminal.mouseEntered(paneView: self, with: event)
        case .page: break
        }
    }
    override func mouseMoved(with event: NSEvent) {
        switch paneContent {
        case .terminal(let terminal): terminal.mouseMoved(paneView: self, with: event)
        case .page: break
        }
    }
    override func mouseDragged(with event: NSEvent) {
        switch paneContent {
        case .terminal(let terminal): terminal.mouseDragged(paneView: self, with: event)
        case .page: break
        }
    }
    override func rightMouseDragged(with event: NSEvent) {
        switch paneContent {
        case .terminal(let terminal): terminal.rightMouseDragged(paneView: self, with: event)
        case .page: break
        }
    }
    override func otherMouseDragged(with event: NSEvent) {
        switch paneContent {
        case .terminal(let terminal): terminal.otherMouseDragged(paneView: self, with: event)
        case .page: break
        }
    }

    override func mouseExited(with event: NSEvent) {
        switch paneContent {
        case .terminal(let terminal): terminal.mouseExited(paneView: self, with: event)
        case .page: break
        }
    }

    override func menu(for event: NSEvent) -> NSMenu? {
        return switch paneContent {
        case .terminal(let terminal): terminal.menu(paneView: self, for: event)
        case .page: nil
        }
    }


    override func selectAll(_ sender: Any?) {
        switch paneContent {
        case .terminal(let terminal): terminal.selectAll(paneView: self, sender)
        case .page: break
        }
    }
    @objc func copy(_ sender: Any?) { copySelectionItem(sender) }
    @objc func paste(_ sender: Any?) {
        switch paneContent {
        case .terminal(let terminal): terminal.paste(paneView: self, sender)
        case .page: break
        }
    }

    @objc func copySelectionItem(_ sender: Any?) {
        switch paneContent {
        case .terminal(let terminal): terminal.copySelectionItem(paneView: self, sender)
        case .page: break
        }
    }

    @objc func promptSelectionItem(_ sender: Any?) {
        whenPageRuns { [weak self] in
            guard let self else { return }
            guard let webview = webviewView, webview.composerAction != nil else { return openPrompt() }
            webview.quoteSelection { [weak self] record, quote in
                guard let self, canPrompt() else { return }
                onPrompt(self, quote, .init(pane: pane, record: record))
            }
        }
    }

    func openPrompt() {
        if case .entering = copyMode { return }
        guard canPrompt() else { beep(); return }
        onPrompt(self, selectionQuote, nil)
    }

    func promptDelivered() {
        switch paneContent {
        case .terminal(let terminal): terminal.promptDelivered(paneView: self)
        case .page: break
        }
    }


    #if KIDO_VISUAL
    var visualAcceptsFirstMouse = true
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { visualAcceptsFirstMouse }
    #endif

    override func pressureChange(with event: NSEvent) {
        switch paneContent {
        case .terminal(let terminal): terminal.pressureChange(with: event)
        case .page: break
        }
    }

    override func scrollWheel(with event: NSEvent) {
        switch paneContent {
        case .terminal(let terminal): terminal.scrollWheel(paneView: self, with: event)
        case .page: break
        }
    }

    // MARK: - Keyboard

    static func mods(_ flags: NSEvent.ModifierFlags) -> ghostty_input_mods_e {
        var mods = GHOSTTY_MODS_NONE.rawValue
        if flags.contains(.shift) { mods |= GHOSTTY_MODS_SHIFT.rawValue }
        if flags.contains(.control) { mods |= GHOSTTY_MODS_CTRL.rawValue }
        if flags.contains(.option) { mods |= GHOSTTY_MODS_ALT.rawValue }
        if flags.contains(.command) { mods |= GHOSTTY_MODS_SUPER.rawValue }
        if flags.contains(.capsLock) { mods |= GHOSTTY_MODS_CAPS.rawValue }
        let raw = flags.rawValue
        if raw & UInt(NX_DEVICERSHIFTKEYMASK) != 0 { mods |= GHOSTTY_MODS_SHIFT_RIGHT.rawValue }
        if raw & UInt(NX_DEVICERCTLKEYMASK) != 0 { mods |= GHOSTTY_MODS_CTRL_RIGHT.rawValue }
        if raw & UInt(NX_DEVICERALTKEYMASK) != 0 { mods |= GHOSTTY_MODS_ALT_RIGHT.rawValue }
        if raw & UInt(NX_DEVICERCMDKEYMASK) != 0 { mods |= GHOSTTY_MODS_SUPER_RIGHT.rawValue }
        return ghostty_input_mods_e(mods)
    }

    #if KIDO_VISUAL
    static var visualKeyTranslation: ((NSEvent, NSEvent.ModifierFlags) -> String?)?
    #endif

    static func characters(_ event: NSEvent, modifiers: NSEvent.ModifierFlags) -> String? {
        #if KIDO_VISUAL
        if let visualKeyTranslation { return visualKeyTranslation(event, modifiers) }
        #endif
        return event.characters(byApplyingModifiers: modifiers)
    }

    // Control characters are left to Ghostty's key encoder, and AppKit's
    // private-use function-key characters are not text.
    private static func text(_ event: NSEvent) -> String? {
        guard let characters = event.characters else { return nil }
        if characters.count == 1, let scalar = characters.unicodeScalars.first {
            if scalar.value < 0x20 {
                return Self.characters(event, modifiers: event.modifierFlags.subtracting(.control))
            }
            if (0xF700...0xF8FF).contains(scalar.value) { return nil }
        }
        return characters
    }

    private static func isComposingControl(_ text: String?, composing: Bool) -> Bool {
        guard composing, let scalars = text?.unicodeScalars, scalars.count == 1 else { return false }
        return scalars.first!.value < 0x20
    }

    @discardableResult


    static func isWebviewInterrupt(_ event: NSEvent) -> Bool {
        event.modifierFlags.intersection([.control, .shift, .option, .command]) == .control &&
            (event.charactersIgnoringModifiers?.lowercased() == "c" ||
                event.keyCode == 8 && event.charactersIgnoringModifiers?.unicodeScalars.contains(where: { !$0.isASCII }) == true)
    }

    override func keyDown(with event: NSEvent) {
        switch paneContent {
        case .terminal(let terminal): terminal.keyDown(paneView: self, with: event)
        case .page: break
        }
    }

    override func keyUp(with event: NSEvent) {
        switch paneContent {
        case .terminal(let terminal): terminal.keyUp(paneView: self, with: event)
        case .page: break
        }
    }

    override func flagsChanged(with event: NSEvent) {
        switch paneContent {
        case .terminal(let terminal): terminal.flagsChanged(paneView: self, with: event)
        case .page: break
        }
    }


    // AppKit offers command and control chords here before keyDown and may
    // turn them into doCommand selectors; an unbound chord is re-sent through
    // the event system and recognised in doCommand by its timestamp. A plain
    // consumed Ghostty binding goes to a menu item with that shortcut first,
    // as in Ghostty's own app.
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        return switch paneContent {
        case .terminal(let terminal): terminal.performKeyEquivalent(paneView: self, with: event)
        case .page: acceptsKeyInput && event.type == .keyDown && webviewFocused && onFontKey(event)
        }
    }

    override func doCommand(by selector: Selector) {
        switch paneContent {
        case .terminal(let terminal): terminal.doCommand(paneView: self, by: selector)
        case .page: break
        }
    }

    // MARK: - NSTextInputClient


    func hasMarkedText() -> Bool {
        return switch paneContent {
        case .terminal(let terminal): terminal.hasMarkedText()
        case .page: false
        }
    }

    func markedRange() -> NSRange {
        return switch paneContent {
        case .terminal(let terminal): terminal.markedRange()
        case .page: NSRange(location: NSNotFound, length: 0)
        }
    }

    func selectedRange() -> NSRange {
        return switch paneContent {
        case .terminal(let terminal): terminal.selectedRange()
        case .page: NSRange(location: NSNotFound, length: 0)
        }
    }

    func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
        switch paneContent {
        case .terminal(let terminal): terminal.setMarkedText(paneView: self, string, selectedRange: selectedRange, replacementRange: replacementRange)
        case .page: break
        }
    }

    func unmarkText() {
        switch paneContent {
        case .terminal(let terminal): terminal.unmarkText(paneView: self)
        case .page: break
        }
    }

    func validAttributesForMarkedText() -> [NSAttributedString.Key] {
        return switch paneContent {
        case .terminal(let terminal): terminal.validAttributesForMarkedText()
        case .page: []
        }
    }

    func attributedSubstring(forProposedRange range: NSRange, actualRange: NSRangePointer?) -> NSAttributedString? {
        return switch paneContent {
        case .terminal(let terminal): terminal.attributedSubstring(forProposedRange: range, actualRange: actualRange)
        case .page: nil
        }
    }

    func characterIndex(for point: NSPoint) -> Int {
        return switch paneContent {
        case .terminal(let terminal): terminal.characterIndex(for: point)
        case .page: NSNotFound
        }
    }

    func firstRect(forCharacterRange range: NSRange, actualRange: NSRangePointer?) -> NSRect {
        return switch paneContent {
        case .terminal(let terminal): terminal.firstRect(paneView: self, forCharacterRange: range, actualRange: actualRange)
        case .page: .zero
        }
    }

    func insertText(_ string: Any, replacementRange: NSRange) {
        switch paneContent {
        case .terminal(let terminal): terminal.insertText(paneView: self, string, replacementRange: replacementRange)
        case .page: break
        }
    }
}
