import AppKit
import GhosttyKit
import KoClientKit
import KoModel

@MainActor final class SessionMetric {
    enum FontAction: CaseIterable {
        case increase, decrease, reset

        var binding: String {
            switch self {
            case .increase: "increase_font_size:1"
            case .decrease: "decrease_font_size:1"
            case .reset: "reset_font_size"
            }
        }
    }

    private let runtime: GhosttyRuntime
    private let host = NSView(frame: .zero)
    private let surface: ghostty_surface_t
    private var scale: CGFloat

    init?(runtime: GhosttyRuntime, scale: CGFloat) {
        self.runtime = runtime
        self.scale = scale
        host.wantsLayer = true
        var config = ghostty_surface_config_new()
        config.platform_tag = GHOSTTY_PLATFORM_MACOS
        config.platform = ghostty_platform_u(macos: ghostty_platform_macos_s(nsview: Unmanaged.passUnretained(host).toOpaque()))
        config.scale_factor = Double(scale)
        config.io_mode = GHOSTTY_SURFACE_IO_MANUAL_MIRROR
        config.kitty_clipboard = false
        guard let surface = ghostty_surface_new(runtime.app, &config) else { return nil }
        self.surface = surface
        _ = ghostty_surface_set_renderer_realized(surface, false)
        ghostty_surface_set_occlusion(surface, false)
    }

    isolated deinit { ghostty_surface_free(surface) }

    var cell: CGSize? {
        guard let pixels = cellPixels else { return nil }
        return CGSize(width: CGFloat(pixels.width) / scale, height: CGFloat(pixels.height) / scale)
    }

    var cellPixels: KoSchema.CellPixels? {
        let size = ghostty_surface_size(surface)
        guard size.cell_width_px > 0, size.cell_height_px > 0 else { return nil }
        return KoSchema.CellPixels(height: Int(size.cell_height_px), width: Int(size.cell_width_px))
    }

    var font: Float { ghostty_surface_font_size(surface) }

    func setScale(_ value: CGFloat) {
        guard value != scale else { return }
        ghostty_surface_set_content_scale(surface, value, value)
        scale = value
    }

    func setFontSize(_ points: Float) {
        let binding = "set_font_size:\(points)"
        _ = ghostty_surface_binding_action(surface, binding, UInt(binding.utf8.count))
    }

    func fontAction(_ event: NSEvent, config: ghostty_config_t) -> FontAction? {
        fontBinding(event, surface: surface, config: config)
    }

    func changeFont(_ action: FontAction) -> Bool {
        let binding = action.binding
        return ghostty_surface_binding_action(surface, binding, UInt(binding.utf8.count))
    }

    func reloadConfig(_ config: ghostty_config_t, font: Float?) {
        ghostty_surface_update_config(surface, config)
        if let font { setFontSize(font) }
    }
}
