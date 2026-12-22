import AppKit
import GhosttyKit
import ImageIO
import QuickLookUI
import Synchronization
import UniformTypeIdentifiers

private final class PreviewBuffer: @unchecked Sendable {
    private var image: ghostty_image_s
    init(_ image: ghostty_image_s) { self.image = image }
    deinit { ghostty_image_free(&image) }
}

struct PreviewPixels: Sendable {
    let width: Int
    let height: Int
    let format: ghostty_image_format_e
    let data: Data
}

enum PreviewSource: Sendable {
    case pixels(PreviewPixels, id: UInt32)
    case file(Data, name: String)
}

extension PreviewPixels {
    init?(taking image: inout ghostty_image_s) {
        guard let pixels = image.data else { return nil }
        width = Int(image.width)
        height = Int(image.height)
        format = image.format
        let buffer = PreviewBuffer(image)
        data = Data(bytesNoCopy: pixels, count: image.len, deallocator: .custom { _, _ in withExtendedLifetime(buffer) {} })
        image = ghostty_image_s()
    }
}

@MainActor final class ImagePreview: NSObject, @MainActor QLPreviewPanelDataSource, @MainActor QLPreviewPanelDelegate {
    static let shared = ImagePreview()
    private override init() { super.init() }
    private enum Preview {
        case writing(UUID)
        case ready(URL)
    }
    private var preview: Preview?
    nonisolated private static let files = PrivateTemporaryDirectory("kido-previews")
    nonisolated private static let stopped = Mutex(false)
    nonisolated static var directory: URL { files.directory }

    func show(_ source: PreviewSource) {
        Task {
            guard await prepare(source) else { return }
            guard NSApp.isActive, let panel = QLPreviewPanel.shared() else { return close() }
            open(panel)
        }
    }

    // Quick Look orders the panel front at a default frame when the preview is not ready within about
    // 0.5 s, and resizes it later. It sets the alpha to 1 when it applies the fitted frame, unless it
    // zooms from a source frame, which starts at the default frame.
    func open(_ panel: QLPreviewPanel) {
        if !panel.isVisible, NSApp.keyWindow is OwnerWindow { panel.alphaValue = 0 }
        panel.makeKeyAndOrderFront(nil)
    }

    func prepare(_ source: PreviewSource) async -> Bool {
        close()
        let token = UUID()
        preview = .writing(token)
        let result = await Task.detached(priority: .userInitiated) { Result { try Self.write(source) } }.value
        guard case .writing(let current) = preview, current == token else {
            if case .success(let url) = result { Self.remove(url) }
            return false
        }
        switch result {
        case .success(let url):
            preview = .ready(url)
            return true
        case .failure(let error):
            preview = nil
            debug("preview failed: \(error)")
            return false
        }
    }

    var ready: Bool {
        if case .ready = preview { return true }
        return false
    }

    func begin(_ panel: QLPreviewPanel) {
        panel.dataSource = self
        panel.delegate = self
        panel.reloadData()
    }

    func close() {
        let old = preview
        preview = nil
        if QLPreviewPanel.sharedPreviewPanelExists(), let panel = QLPreviewPanel.shared(), panel.delegate === self {
            panel.orderOut(nil)
            panel.alphaValue = 1
            panel.dataSource = nil
            panel.delegate = nil
        }
        if case .ready(let url) = old { Self.remove(url) }
    }

    func sweep() { Self.files.sweep() }

    func stop() {
        close()
        Self.stopped.withLock { stopped in
            stopped = true
            Self.files.remove()
        }
    }

    func numberOfPreviewItems(in panel: QLPreviewPanel!) -> Int {
        if case .ready = preview { return 1 }
        return 0
    }

    func previewPanel(_ panel: QLPreviewPanel!, previewItemAt index: Int) -> (any QLPreviewItem)! {
        if case .ready(let url) = preview { return url as NSURL }
        return nil
    }

    func previewPanel(_ panel: QLPreviewPanel!, handle event: NSEvent!) -> Bool {
        if event.type == .keyDown, event.keyCode == 49 || event.keyCode == 53 {
            close()
            return true
        }
        return false
    }

    func windowWillClose(_ notification: Notification) { close() }

    nonisolated private static func write(_ source: PreviewSource) throws -> URL {
        guard !stopped.withLock({ $0 }) else { throw CocoaError(.userCancelled) }
        let data: Data, name: String
        switch source {
        case .file(let bytes, let raw):
            data = bytes
            var safe = raw.components(separatedBy: CharacterSet(charactersIn: "/\\")).last ?? "preview"
            safe = safe.components(separatedBy: .controlCharacters).joined(separator: "_")
            while safe.utf8.count > 255 { safe.removeLast() }
            name = safe.isEmpty || safe == "." || safe == ".." ? "preview" : safe
        case .pixels(let image, let id):
            let channels: Int
            switch image.format {
            case GHOSTTY_IMAGE_FORMAT_GRAY: channels = 1
            case GHOSTTY_IMAGE_FORMAT_GRAY_ALPHA: channels = 2
            case GHOSTTY_IMAGE_FORMAT_RGB: channels = 3
            case GHOSTTY_IMAGE_FORMAT_RGBA: channels = 4
            default: throw CocoaError(.fileWriteUnknown)
            }
            let alpha = channels == 2 || channels == 4
            guard let space = CGColorSpace(name: channels <= 2 ? CGColorSpace.genericGrayGamma2_2 : CGColorSpace.sRGB),
                  let provider = CGDataProvider(data: image.data as CFData),
                  let cg = CGImage(width: image.width, height: image.height, bitsPerComponent: 8,
                                   bitsPerPixel: channels * 8, bytesPerRow: image.width * channels,
                                   space: space, bitmapInfo: CGBitmapInfo(rawValue: (alpha ? CGImageAlphaInfo.last : .none).rawValue),
                                   provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
            else { throw CocoaError(.fileWriteUnknown) }
            guard let png = cg.png else { throw CocoaError(.fileWriteUnknown) }
            data = png
            name = "image-\(id).png"
        }
        return try stopped.withLock { stopped in
            guard !stopped else { throw CocoaError(.userCancelled) }
            try files.prepare()
            let folder = directory.appendingPathComponent(UUID().uuidString, isDirectory: true)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
            let url = folder.appendingPathComponent(name)
            guard FileManager.default.createFile(atPath: url.path, contents: data, attributes: [.posixPermissions: 0o600]) else {
                try? FileManager.default.removeItem(at: folder)
                throw CocoaError(.fileWriteUnknown)
            }
            return url
        }
    }

    nonisolated private static func remove(_ url: URL) { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
}

extension CGImage {
    nonisolated var png: Data? {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(destination, self, nil)
        return CGImageDestinationFinalize(destination) ? data as Data : nil
    }
}

extension PaneView.TerminalContent {
    func surfacePoint(paneView: PaneView, _ point: NSPoint) -> NSPoint {
        NSPoint(x: point.x, y: paneView.bounds.height - point.y - renderInsets.top)
    }

    func screenRect(paneView: PaneView, _ rect: NSRect) -> NSRect {
        let local = NSRect(x: rect.minX, y: paneView.bounds.height - renderInsets.top - rect.maxY, width: rect.width, height: rect.height)
        let converted = paneView.convert(local, to: nil)
        return paneView.window?.convertToScreen(converted) ?? converted
    }

    func contentHit(paneView: PaneView, _ point: NSPoint) -> ghostty_hit_s {
        var hit = ghostty_hit_s()
        let position = surfacePoint(paneView: paneView, point)
        guard !paneView.disposed, paneView.bounds.contains(point), !inRenderBand(paneView: paneView, point) else { return hit }
        _ = ghostty_surface_content_at(surface, position.x, position.y, &hit)
        return hit
    }

    func activateContent(paneView: PaneView, _ hit: ghostty_hit_s, at point: NSPoint) {
        guard !paneView.disposed else { return }
        let position = surfacePoint(paneView: paneView, point)
        if hit.kind == GHOSTTY_HIT_LINK {
            _ = ghostty_surface_open_link_at(surface, position.x, position.y)
        } else {
            var hit = hit
            var image = ghostty_image_s()
            guard ghostty_surface_image_copy(surface, &hit, &image) == GHOSTTY_SUCCESS else { return }
            defer { ghostty_image_free(&image) }
            guard let pixels = PreviewPixels(taking: &image), paneView.window != nil else { return }
            ImagePreview.shared.show(.pixels(pixels, id: hit.image_id))
        }
    }
}
